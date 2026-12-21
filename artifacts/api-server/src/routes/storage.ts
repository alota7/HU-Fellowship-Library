import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Router, type IRouter, type Request, type Response } from 'express';

import {
  buildB2ObjectKey,
  createPresignedDownloadUrl,
  createPresignedUploadUrl,
  getMissingB2EnvVars,
  inferContentTypeFromKey,
  isB2Configured,
  isB2ObjectKey,
  uploadObjectToB2,
  type StoragePurpose,
} from '../lib/b2Storage';
import {
  getTrustedRequestOrigin,
  safeDecodeURIComponent,
} from '../lib/httpSecurity';
import { checkDbRateLimit } from '../lib/rateLimit';
import { RequestUploadUrlBody, RequestUploadUrlResponse } from '@workspace/api-zod';
import { getSessionUser } from './library';

const router: IRouter = Router();

const LOCAL_UPLOADS_DIR = path.resolve(process.cwd(), 'uploads');
const MAX_COVER_BYTES = 50 * 1024 * 1024; // 50 MB for cover images
const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB for books and study notes
// Vercel Serverless Functions cap request payloads at 4.5 MB, so route larger uploads straight to B2.
const VERCEL_SAFE_PROXY_UPLOAD_BYTES = 4 * 1024 * 1024;
const DIRECT_BUFFER_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
const SAFE_FILE_ID_RE = /^[a-zA-Z0-9_-]{8,80}$/;

async function readUploadBuffer(req: Request, maxBytes: number): Promise<Buffer> {
  const existingBody = (req as { body?: unknown }).body;
  if (Buffer.isBuffer(existingBody)) {
    if (existingBody.byteLength > maxBytes) {
      throw Object.assign(new Error('File exceeds proxy upload buffer limit.'), { statusCode: 413 });
    }
    return existingBody;
  }

  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw Object.assign(new Error('File exceeds proxy upload buffer limit.'), { statusCode: 413 });
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

const ALLOWED_EXTENSIONS: Record<StoragePurpose, string[]> = {
  cover: ['png', 'jpg', 'jpeg', 'webp'],
  book: ['pdf', 'epub', 'doc', 'docx'],
  'study-note': ['pdf', 'epub', 'doc', 'docx', 'txt'],
};

const VALID_PURPOSES = new Set<StoragePurpose>(['cover', 'book', 'study-note']);

function hasValidMagicBytes(buf: Buffer, ext: string): boolean {
  if (buf.byteLength === 0) return false;
  switch (ext) {
    case 'png':
      return buf.byteLength >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
    case 'jpg':
    case 'jpeg':
      return buf.byteLength >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    case 'webp':
      return (
        buf.byteLength >= 12 &&
        buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
        buf.subarray(8, 12).toString('ascii') === 'WEBP'
      );
    case 'pdf':
      return buf.byteLength >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-';
    case 'epub':
    case 'docx':
      return buf.byteLength >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05);
    case 'doc':
      return buf.byteLength >= 4 && buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0;
    case 'txt':
      return !buf.subarray(0, Math.min(buf.byteLength, 8192)).includes(0x00);
    default:
      return false;
  }
}

function validateUploadMetadata(purpose: StoragePurpose, filename: string, size?: number): string | null {
  const cleanName = filename.trim();
  const dotIdx = cleanName.lastIndexOf('.');
  if (!cleanName || cleanName.length > 200 || dotIdx <= 0) {
    return purpose === 'cover'
      ? 'Cover images must be PNG, JPG, or WebP.'
      : 'Unsupported file type. Choose a PDF, EPUB, Word document, or text file where allowed.';
  }

  const extension = cleanName.slice(dotIdx + 1).toLowerCase();
  if (!ALLOWED_EXTENSIONS[purpose].includes(extension)) {
    return purpose === 'cover'
      ? 'Cover images must be PNG, JPG, or WebP.'
      : 'Unsupported file type. Choose a PDF, EPUB, Word document, or text file where allowed.';
  }

  if (typeof size === 'number') {
    if (!Number.isFinite(size) || size < 0) {
      return 'Invalid upload file size.';
    }
    const maxSize = purpose === 'cover' ? MAX_COVER_BYTES : MAX_DOCUMENT_BYTES;
    if (size > maxSize) {
      return purpose === 'cover'
        ? 'Cover images must be 50 MB or smaller.'
        : 'File exceeds maximum supported size (2 GB).';
    }
  }
  return null;
}

/**
 * POST /storage/uploads/request-url
 *
 * Prepares an authenticated upload target backed by private Backblaze B2 storage.
 */
router.post(
  '/storage/uploads/request-url',
  async (req: Request, res: Response): Promise<void> => {
    const user = getSessionUser(req);
    if (!user) {
      res.status(401).json({ error: 'Please log in first.' });
      return;
    }

    const parsed = RequestUploadUrlBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid upload request metadata.' });
      return;
    }

    const { name, size, contentType, purpose } = parsed.data;
    if (purpose !== 'study-note' && user.role !== 'admin') {
      res.status(403).json({ error: 'Administrator access is required.' });
      return;
    }

    const uploadLimit = await checkDbRateLimit({
      key: `upload_req:user:${user.id}`,
      maxAttempts: 60,
      windowMs: 15 * 60 * 1000,
    });
    if (!uploadLimit.allowed) {
      res.status(429).json({
        error: `Too many upload requests. Please wait ${uploadLimit.retryAfterSeconds} seconds.`,
      });
      return;
    }

    const validationError = validateUploadMetadata(purpose, name, size);
    if (validationError) {
      res.status(validationError.includes('50 MB') || validationError.includes('2 GB') ? 413 : 400).json({
        error: validationError,
      });
      return;
    }

    if (!isB2Configured()) {
      const missing = getMissingB2EnvVars();
      res.status(503).json({
        error: `Backblaze B2 storage is not configured. Missing environment variable(s): ${missing.join(', ')}.`,
      });
      return;
    }

    try {
      const fileId = crypto.randomUUID();
      const objectKey = buildB2ObjectKey(purpose, fileId, name);
      const safeFilename = objectKey.split('/').pop() || 'file';
      const useDirectB2Upload =
        process.env.B2_DIRECT_UPLOAD === 'true' ||
        (process.env.VERCEL === '1' && size > VERCEL_SAFE_PROXY_UPLOAD_BYTES);

      const uploadURL = useDirectB2Upload
        ? (
            await createPresignedUploadUrl({
              key: objectKey,
              contentType: contentType || inferContentTypeFromKey(objectKey),
              expiresInSeconds: 900,
            })
          ).url
        : `${getTrustedRequestOrigin(req)}/api/storage/uploads/b2/${purpose}/${fileId}/${encodeURIComponent(safeFilename)}`;

      res.json(
        RequestUploadUrlResponse.parse({
          uploadURL,
          objectPath: objectKey,
          metadata: { name, size, contentType, purpose },
        }),
      );
    } catch (error) {
      req.log.error({ err: error }, 'Error preparing Backblaze B2 upload URL');
      res.status(500).json({ error: 'Failed to prepare Backblaze B2 upload.' });
    }
  },
);

/**
 * PUT /storage/uploads/b2/:purpose/:fileId/:filename
 *
 * Authenticates the caller and streams the uploaded PDF/document/cover
 * directly to the private Backblaze B2 bucket using AWS S3 SDK.
 */
router.put(
  '/storage/uploads/b2/:purpose/:fileId/:filename',
  async (req: Request, res: Response): Promise<void> => {
    const user = getSessionUser(req);
    if (!user) {
      res.status(401).json({ error: 'Please log in first.' });
      return;
    }

    const rawPurpose = String(req.params.purpose || '') as StoragePurpose;
    if (!VALID_PURPOSES.has(rawPurpose)) {
      res.status(400).json({ error: 'Invalid upload purpose.' });
      return;
    }
    if (rawPurpose !== 'study-note' && user.role !== 'admin') {
      res.status(403).json({ error: 'Administrator access is required.' });
      return;
    }

    if (!isB2Configured()) {
      const missing = getMissingB2EnvVars();
      res.status(503).json({
        error: `Backblaze B2 storage is not configured. Missing environment variable(s): ${missing.join(', ')}.`,
      });
      return;
    }

    const fileId = String(req.params.fileId || '');
    if (!SAFE_FILE_ID_RE.test(fileId)) {
      res.status(400).json({ error: 'Invalid file upload identifier.' });
      return;
    }

    const decodedFilename = safeDecodeURIComponent(String(req.params.filename || 'file'));
    if (!decodedFilename) {
      res.status(400).json({ error: 'Invalid upload filename encoding.' });
      return;
    }

    const rawLength = req.headers['content-length'];
    const contentLength = rawLength ? Number(rawLength) : undefined;
    const validationError = validateUploadMetadata(rawPurpose, decodedFilename, contentLength);
    if (validationError) {
      res.status(validationError.includes('50 MB') || validationError.includes('2 GB') ? 413 : 400).json({
        error: validationError,
      });
      return;
    }

    try {
      const objectKey = buildB2ObjectKey(rawPurpose, fileId, decodedFilename);
      const ext = objectKey.toLowerCase().split('.').pop() ?? '';
      const contentType = inferContentTypeFromKey(objectKey);
      const shouldBufferUpload =
        process.env.VERCEL === '1' ||
        Buffer.isBuffer((req as { body?: unknown }).body) ||
        (typeof contentLength === 'number' && !Number.isNaN(contentLength) && contentLength <= DIRECT_BUFFER_UPLOAD_MAX_BYTES);

      const uploadBody = shouldBufferUpload
        ? await readUploadBuffer(req, DIRECT_BUFFER_UPLOAD_MAX_BYTES)
        : req;

      if (Buffer.isBuffer(uploadBody)) {
        if (uploadBody.byteLength === 0) {
          res.status(400).json({ error: 'Selected file is empty.' });
          return;
        }
        if (!hasValidMagicBytes(uploadBody, ext)) {
          res.status(400).json({ error: 'File contents do not match the declared file type.' });
          return;
        }
      }

      const result = await uploadObjectToB2({
        key: objectKey,
        body: uploadBody,
        contentType,
        contentLength: Buffer.isBuffer(uploadBody) ? uploadBody.byteLength : contentLength,
      });

      res.status(200).json({ ok: true, key: result.key, etag: result.etag });
    } catch (error) {
      const errObj = error as { Code?: string; name?: string; message?: string; statusCode?: number } | null;
      if (errObj?.statusCode === 413) {
        res.status(413).json({ error: 'File is too large for server proxy upload.' });
        return;
      }
      req.log.error({ err: error }, 'Error uploading file to Backblaze B2');
      const code = errObj?.Code || errObj?.name || '';
      const message = code === 'InvalidAccessKeyId'
        ? 'Backblaze B2 rejected B2_KEY_ID (InvalidAccessKeyId). Set B2_KEY_ID to the Backblaze keyID, not keyName.'
        : code === 'SignatureDoesNotMatch'
          ? 'Backblaze B2 rejected B2_APPLICATION_KEY (SignatureDoesNotMatch). Check B2_APPLICATION_KEY matches B2_KEY_ID.'
          : code === 'AccessDenied'
            ? 'Backblaze B2 denied write access (AccessDenied). Ensure this application key has Write permission on the bucket.'
            : code === 'NoSuchBucket'
              ? 'Backblaze B2 bucket was not found (NoSuchBucket). Check B2_BUCKET_NAME.'
              : 'Failed to upload file to Backblaze B2 storage.';
      res.status(500).json({ error: message });
    }
  },
);

/**
 * GET /storage/b2/cover?key=covers/...
 *
 * Generates a short-lived presigned B2 URL strictly for cover image previews (`covers/`).
 */
router.get('/storage/b2/cover', async (req: Request, res: Response): Promise<void> => {
  const key = typeof req.query.key === 'string' ? req.query.key.trim() : '';
  if (!isB2ObjectKey(key) || !key.startsWith('covers/')) {
    res.status(400).json({ error: 'Invalid cover image key.' });
    return;
  }

  if (!isB2Configured()) {
    res.status(503).json({ error: 'Backblaze B2 storage is not configured.' });
    return;
  }

  try {
    const signed = await createPresignedDownloadUrl(key, {
      expiresInSeconds: 300,
      download: false,
    });
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    res.redirect(302, signed.url);
  } catch (error) {
    req.log.error({ err: error }, 'Error signing B2 cover URL');
    res.status(500).json({ error: 'Failed to generate cover image URL.' });
  }
});

/**
 * Legacy local upload read route (kept only for backward compatibility with pre-B2 files).
 * Enforces authentication for non-image files (PDF/EPUB/DOC/DOCX/TXT).
 */
const handleLegacyFileServing = (req: Request, res: Response): void => {
  const fileId = String(req.params.fileId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const decodedRaw = safeDecodeURIComponent(String(req.params.filename || ''));
  if (!fileId || !decodedRaw) {
    res.status(400).json({ error: 'Invalid file path.' });
    return;
  }

  const decoded = path.basename(decodedRaw);
  const ext = decoded.toLowerCase().split('.').pop() ?? '';
  const isImage = ['png', 'jpg', 'jpeg', 'webp'].includes(ext);

  if (!isImage && !getSessionUser(req)) {
    res.status(401).json({ error: 'Please log in first to access library files.' });
    return;
  }

  const targetPath = path.resolve(LOCAL_UPLOADS_DIR, fileId, decoded);
  if (!decoded || !targetPath.startsWith(LOCAL_UPLOADS_DIR + path.sep) || !fs.existsSync(targetPath)) {
    res.status(404).json({ error: 'File not found' });
    return;
  }

  res.setHeader('X-Content-Type-Options', 'nosniff');
  const isDownload = req.query.download === '1' || req.query.download === 'true';
  if (isDownload) {
    res.download(targetPath, decoded);
    return;
  }

  res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(decoded)}"`);
  res.sendFile(targetPath);
};

router.get('/storage/uploads/file/:fileId/:filename', handleLegacyFileServing);
router.get('/storage/api/storage/uploads/file/:fileId/:filename', handleLegacyFileServing);

export default router;
