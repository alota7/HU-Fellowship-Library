import {
  boolean,
  integer,
  pgTable,
  serial,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

export const libraryUsers = pgTable("library_users", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  googleSub: text("google_sub").unique(),
  role: text("role").$type<"member" | "admin">().notNull().default("member"),
  phone: text("phone").notNull().default(""),
  department: text("department").notNull().default(""),
  schoolYear: text("school_year").notNull().default(""),
  emailVerified: boolean("email_verified").notNull().default(false),
  passwordHash: text("password_hash").notNull(),
});

export const libraryPasswordResetOtps = pgTable("library_password_reset_otps", {
  id: serial("id").primaryKey(),
  userId: integer("user_id")
    .references(() => libraryUsers.id, { onDelete: "cascade" })
    .notNull(),
  email: text("email").notNull(),
  codeHash: text("code_hash").notNull(),
  codeSalt: text("code_salt").notNull(),
  attempts: integer("attempts").notNull().default(0),
  maxAttempts: integer("max_attempts").notNull().default(5),
  expiresAt: timestamp("expires_at", {
    withTimezone: true,
    mode: "date",
  }).notNull(),
  verifiedAt: timestamp("verified_at", {
    withTimezone: true,
    mode: "date",
  }),
  resetTokenHash: text("reset_token_hash"),
  resetTokenExpiresAt: timestamp("reset_token_expires_at", {
    withTimezone: true,
    mode: "date",
  }),
  usedAt: timestamp("used_at", {
    withTimezone: true,
    mode: "date",
  }),
  requestedIp: text("requested_ip"),
  createdAt: timestamp("created_at", {
    withTimezone: true,
    mode: "date",
  })
    .notNull()
    .defaultNow(),
});

export const libraryOAuthStates = pgTable("library_oauth_states", {
  id: serial("id").primaryKey(),
  stateHash: text("state_hash").notNull().unique(),
  kind: text("kind")
    .$type<"oauth_state" | "oauth_login_code" | "oauth_register_ticket">()
    .notNull(),
  nonce: text("nonce"),
  codeVerifier: text("code_verifier"),
  redirectOrigin: text("redirect_origin"),
  mode: text("mode"),
  userId: integer("user_id").references(() => libraryUsers.id, {
    onDelete: "cascade",
  }),
  googleSub: text("google_sub"),
  googleEmail: text("google_email"),
  googleName: text("google_name"),
  expiresAt: timestamp("expires_at", {
    withTimezone: true,
    mode: "date",
  }).notNull(),
  consumedAt: timestamp("consumed_at", {
    withTimezone: true,
    mode: "date",
  }),
  createdAt: timestamp("created_at", {
    withTimezone: true,
    mode: "date",
  })
    .notNull()
    .defaultNow(),
});

export const libraryRateLimits = pgTable("library_rate_limits", {
  key: text("key").primaryKey(),
  count: integer("count").notNull().default(1),
  windowStart: timestamp("window_start", {
    withTimezone: true,
    mode: "date",
  })
    .notNull()
    .defaultNow(),
  lastAttemptAt: timestamp("last_attempt_at", {
    withTimezone: true,
    mode: "date",
  })
    .notNull()
    .defaultNow(),
});

export const librarySessions = pgTable("library_sessions", {
  token: text("token").primaryKey(),
  userId: integer("user_id")
    .references(() => libraryUsers.id, { onDelete: "cascade" })
    .notNull(),
  expiresAt: timestamp("expires_at", {
    withTimezone: true,
    mode: "date",
  }).notNull(),
  createdAt: timestamp("created_at", {
    withTimezone: true,
    mode: "date",
  })
    .notNull()
    .defaultNow(),
});

export const libraryCategories = pgTable("library_categories", {
  id: serial("id").primaryKey(),
  name: text("name").notNull().unique(),
});

export const libraryBooks = pgTable("library_books", {
  id: serial("id").primaryKey(),
  title: text("title").notNull(),
  author: text("author").notNull(),
  type: text("type").$type<"hardcopy" | "softcopy">().notNull(),
  category: text("category").notNull(),
  language: text("language"),
  description: text("description").notNull(),
  isbn: text("isbn"),
  publisher: text("publisher"),
  year: integer("year"),
  coverUrl: text("cover_url"),
  fileUrl: text("file_url"),
  available: integer("available").notNull().default(0),
  total: integer("total").notNull().default(0),
  featured: boolean("featured").notNull().default(false),
});

export const libraryStudyNotes = pgTable("library_study_notes", {
  id: serial("id").primaryKey(),
  title: text("title").notNull(),
  author: text("author").notNull(),
  authorUserId: integer("author_user_id").references(() => libraryUsers.id, {
    onDelete: "set null",
  }),
  type: text("type").$type<"summer" | "personal">().notNull(),
  status: text("status")
    .$type<"approved" | "pending" | "rejected">()
    .notNull()
    .default("pending"),
  description: text("description").notNull(),
  fileUrl: text("file_url"),
  submittedAt: timestamp("submitted_at", {
    withTimezone: true,
    mode: "date",
  })
    .notNull()
    .defaultNow(),
});

export const libraryQuestions = pgTable("library_questions", {
  id: serial("id").primaryKey(),
  memberId: integer("member_id").references(() => libraryUsers.id, {
    onDelete: "cascade",
  }),
  memberName: text("member_name").notNull(),
  memberEmail: text("member_email").notNull(),
  category: text("category").notNull().default("Bible Study"),
  question: text("question").notNull(),
  details: text("details"),
  answer: text("answer"),
  answeredBy: text("answered_by"),
  status: text("status")
    .$type<"pending" | "answered">()
    .notNull()
    .default("pending"),
  createdAt: timestamp("created_at", {
    withTimezone: true,
    mode: "date",
  })
    .notNull()
    .defaultNow(),
  answeredAt: timestamp("answered_at", {
    withTimezone: true,
    mode: "date",
  }),
});

export const libraryBorrowingRequests = pgTable("library_borrowing_requests", {
  id: serial("id").primaryKey(),
  bookId: integer("book_id")
    .references(() => libraryBooks.id, { onDelete: "cascade" })
    .notNull(),
  memberId: integer("member_id")
    .references(() => libraryUsers.id, { onDelete: "cascade" })
    .notNull(),
  memberName: text("member_name").notNull(),
  memberEmail: text("member_email").notNull(),
  status: text("status").notNull().default("pending"),
  rejectionReason: text("rejection_reason"),
  requestedAt: timestamp("requested_at", {
    withTimezone: true,
    mode: "date",
  })
    .notNull()
    .defaultNow(),
});

export const libraryBorrowings = pgTable("library_borrowings", {
  id: serial("id").primaryKey(),
  bookId: integer("book_id")
    .references(() => libraryBooks.id, { onDelete: "cascade" })
    .notNull(),
  memberId: integer("member_id")
    .references(() => libraryUsers.id, { onDelete: "cascade" })
    .notNull(),
  memberName: text("member_name").notNull(),
  memberEmail: text("member_email").notNull(),
  dueDate: text("due_date").notNull(),
  loanDays: integer("loan_days").notNull().default(14),
  status: text("status").notNull().default("borrowed"),
  borrowedAt: timestamp("borrowed_at", {
    withTimezone: true,
    mode: "date",
  })
    .notNull()
    .defaultNow(),
  returnedAt: timestamp("returned_at", {
    withTimezone: true,
    mode: "date",
  }),
});
