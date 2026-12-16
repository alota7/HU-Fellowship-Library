import { useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist/types/src/display/api';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { AlertCircle, Download, LoaderCircle, Minus, Plus, RotateCw } from 'lucide-react';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface InAppPdfViewerProps {
  url: string;
  title: string;
  onDownload: () => void;
  downloading?: boolean;
}

interface PdfPageCanvasProps {
  doc: PDFDocumentProxy;
  pageNumber: number;
  containerWidth: number;
  zoom: number;
  defaultAspectRatio: number;
  onVisible: (pageNumber: number) => void;
}

function PdfPageCanvas({
  doc,
  pageNumber,
  containerWidth,
  zoom,
  defaultAspectRatio,
  onVisible,
}: PdfPageCanvasProps) {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [shouldRender, setShouldRender] = useState(pageNumber <= 2);
  const [pageSize, setPageSize] = useState<{ width: number; height: number }>(() => {
    const w = Math.max(240, Math.round(containerWidth * zoom));
    return { width: w, height: Math.round(w * defaultAspectRatio) };
  });

  useEffect(() => {
    const el = wrapperRef.current;
    if (!el) return;

    const renderObserver = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setShouldRender(true);
        }
      },
      { rootMargin: '700px 0px' },
    );

    const visibleObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting && entry.intersectionRatio >= 0.25) {
            onVisible(pageNumber);
          }
        }
      },
      { threshold: [0.25, 0.5] },
    );

    renderObserver.observe(el);
    visibleObserver.observe(el);
    return () => {
      renderObserver.disconnect();
      visibleObserver.disconnect();
    };
  }, [pageNumber, onVisible]);

  useEffect(() => {
    if (!shouldRender || containerWidth <= 0) return;
    let cancelled = false;
    let renderTask: RenderTask | null = null;

    (async () => {
      try {
        const page = await doc.getPage(pageNumber);
        if (cancelled) return;

        const baseViewport = page.getViewport({ scale: 1 });
        const targetCssWidth = Math.max(240, Math.floor(containerWidth * zoom));
        const scale = targetCssWidth / baseViewport.width;
        const cssViewport = page.getViewport({ scale });
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const renderViewport = page.getViewport({ scale: scale * dpr });

        const cssW = Math.floor(cssViewport.width);
        const cssH = Math.floor(cssViewport.height);
        setPageSize({ width: cssW, height: cssH });

        const canvas = canvasRef.current;
        if (!canvas || cancelled) return;

        canvas.width = Math.floor(renderViewport.width);
        canvas.height = Math.floor(renderViewport.height);
        canvas.style.width = `${cssW}px`;
        canvas.style.height = `${cssH}px`;

        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        renderTask = page.render({
          canvas,
          canvasContext: ctx,
          viewport: renderViewport,
        });
        await renderTask.promise;
      } catch {
        // Ignore cancelled render tasks when zooming or closing
      }
    })();

    return () => {
      cancelled = true;
      if (renderTask) {
        try {
          renderTask.cancel();
        } catch {
          // ignore
        }
      }
    };
  }, [doc, pageNumber, containerWidth, zoom, shouldRender]);

  return (
    <div
      ref={wrapperRef}
      data-page-number={pageNumber}
      style={{
        width: `${pageSize.width}px`,
        minHeight: `${pageSize.height}px`,
      }}
      className="mx-auto shrink-0 overflow-hidden rounded-sm bg-white shadow-md ring-1 ring-black/10"
    >
      <canvas ref={canvasRef} className="block bg-white" />
    </div>
  );
}

export function InAppPdfViewer({
  url,
  title,
  onDownload,
  downloading = false,
}: InAppPdfViewerProps) {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [currentPage, setCurrentPage] = useState(1);
  const [defaultAspectRatio, setDefaultAspectRatio] = useState(1.414);
  const [containerWidth, setContainerWidth] = useState(() =>
    typeof window !== 'undefined' ? Math.max(280, Math.min(window.innerWidth - 24, 920)) : 640,
  );
  const [zoom, setZoom] = useState(1);
  const [loadProgress, setLoadProgress] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;

    const updateWidth = () => {
      const w = Math.max(260, Math.min(el.clientWidth - 24, 920));
      setContainerWidth(w);
    };

    updateWidth();
    const ro = new ResizeObserver(updateWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setErrorMsg(null);
    setLoadProgress(null);
    setDoc(null);
    setNumPages(0);
    setCurrentPage(1);

    const loadingTask = pdfjsLib.getDocument({
      url,
      withCredentials: false,
      disableAutoFetch: false,
    });

    loadingTask.onProgress = ({ loaded, total }: { loaded: number; total: number }) => {
      if (!active) return;
      if (total > 0) {
        setLoadProgress(Math.min(100, Math.round((loaded / total) * 100)));
      }
    };

    let loadedDoc: PDFDocumentProxy | null = null;
    loadingTask.promise
      .then(async (pdf) => {
        if (!active) {
          void pdf.cleanup(false).catch(() => undefined);
          return;
        }
        loadedDoc = pdf;
        try {
          const firstPage = await pdf.getPage(1);
          const vp = firstPage.getViewport({ scale: 1 });
          if (active && vp.width > 0 && vp.height > 0) {
            setDefaultAspectRatio(vp.height / vp.width);
          }
        } catch {
          // Keep default A4 ratio
        }
        if (!active) return;
        setDoc(pdf);
        setNumPages(pdf.numPages);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (!active) return;
        const message =
          err instanceof Error && err.message
            ? err.message
            : 'Unable to display this PDF inside the reader.';
        setErrorMsg(message);
        setLoading(false);
      });

    return () => {
      active = false;
      if (loadedDoc) {
        void loadedDoc.cleanup(false).catch(() => undefined);
      }
      void loadingTask.destroy().catch(() => undefined);
    };
  }, [url, attempt]);

  const zoomOut = () => setZoom((z) => Math.max(0.6, Math.round((z - 0.2) * 10) / 10));
  const zoomIn = () => setZoom((z) => Math.min(2.4, Math.round((z + 0.2) * 10) / 10));

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-zinc-200 dark:bg-zinc-900">
      {!loading && !errorMsg && numPages > 0 && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-background/95 px-3 py-1.5 text-xs text-muted-foreground sm:px-5">
          <span className="font-mono font-semibold text-foreground" data-testid="reader-page-count">
            Page {currentPage} / {numPages}
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={zoomOut}
              disabled={zoom <= 0.6}
              aria-label="Zoom out"
              className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-border bg-card text-foreground hover:bg-secondary disabled:opacity-40"
            >
              <Minus size={14} />
            </button>
            <button
              type="button"
              onClick={() => setZoom(1)}
              className="min-w-[46px] rounded-md px-1.5 py-1 text-center font-mono text-[11px] font-semibold text-foreground hover:bg-secondary"
              title="Reset zoom to fit width"
            >
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              onClick={zoomIn}
              disabled={zoom >= 2.4}
              aria-label="Zoom in"
              className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-border bg-card text-foreground hover:bg-secondary disabled:opacity-40"
            >
              <Plus size={14} />
            </button>
          </div>
        </div>
      )}

      <div
        ref={scrollContainerRef}
        className="min-h-0 flex-1 overflow-auto overscroll-contain px-3 py-4 sm:px-6"
        aria-label={title}
      >
        {loading && (
          <div className="flex h-full min-h-[260px] flex-col items-center justify-center gap-3 text-center text-muted-foreground">
            <LoaderCircle size={28} className="animate-spin text-primary" />
            <div className="text-sm font-medium text-foreground">
              Opening book{loadProgress !== null ? `… ${loadProgress}%` : '…'}
            </div>
            {loadProgress !== null && (
              <div className="h-1.5 w-48 overflow-hidden rounded-full bg-border">
                <div
                  className="h-full rounded-full bg-primary transition-all duration-150"
                  style={{ width: `${loadProgress}%` }}
                />
              </div>
            )}
          </div>
        )}

        {!loading && errorMsg && (
          <div className="mx-auto mt-10 flex max-w-md flex-col items-center gap-4 rounded-2xl border border-border bg-card p-6 text-center shadow-sm">
            <AlertCircle size={32} className="text-destructive" />
            <div className="space-y-1">
              <h3 className="font-serif text-lg font-bold text-foreground">
                Could not open this file inline
              </h3>
              <p className="text-xs leading-5 text-muted-foreground">{errorMsg}</p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                onClick={() => setAttempt((a) => a + 1)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-secondary px-4 py-2 text-xs font-bold text-foreground hover:bg-secondary/80"
              >
                <RotateCw size={14} /> Retry
              </button>
              <button
                type="button"
                disabled={downloading}
                onClick={onDownload}
                className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-xs font-bold text-primary-foreground hover:opacity-95 disabled:opacity-60"
              >
                <Download size={14} /> Download
              </button>
            </div>
          </div>
        )}

        {!loading && !errorMsg && doc && numPages > 0 && (
          <div className="flex flex-col items-center gap-4 pb-10">
            {Array.from({ length: numPages }, (_, idx) => (
              <PdfPageCanvas
                key={`${numPages}-${idx + 1}`}
                doc={doc}
                pageNumber={idx + 1}
                containerWidth={containerWidth}
                zoom={zoom}
                defaultAspectRatio={defaultAspectRatio}
                onVisible={setCurrentPage}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
