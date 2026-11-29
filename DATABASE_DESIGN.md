# DATABASE_DESIGN.md — SQL Mastery 数据库设计文档

> 文档版本：1.0
> 依据：《SQL Mastery 产品需求文档（PRD）v1.0》
> 目标数据库：PostgreSQL 16+（Platform Database 与 Practice Database 物理/逻辑隔离）
> ORM：Prisma（仅限 Platform Database）
> 目标读者：后端、判题 Worker、DBA、测试与项目维护人员

---

> **本版说明（2026-11-29 三方案合并稿）**：以 qianwen 基线为主体，第 2 章 Prisma Schema 替换为 kimi 完整版（26 model / 12 enum / 逐用例判题结果表），第 5 章并入 gemini 的三张分模块 ER 小图（5.5-5.7，实体名已对齐），第 7 章替换为 kimi 的约束与关系说明并保留基线的隐藏用例防线与数据保留策略（7.4/7.5）。qianwen 原第 2 章全文存档于附录 A，原第 7 章被替换部分可在基线文件 DATABASE_DESIGN-qianwen.md 中查阅。

## 1. 总体架构与设计原则

### 1.1 双数据库隔离（PRD 8.1 硬约束）

本系统存在两类数据库，**必须严格分离**：

| 数据库 | 内容 | 访问方 | 用户 SQL |
|---|---|---|---|
| **Platform Database**（`sql_mastery_platform`） | 用户、角色、题目、分类、知识点、数据集元数据、判题用例、提交、进度、课程、挑战、审计 | NestJS 业务服务（经 Prisma）、Judge Worker（读题目/写结果） | **绝对禁止** |
| **Practice Database**（`sql_mastery_practice`） | 电商、支付、库存、SaaS、保险等模拟业务数据（PRD 8.3） | SQL Execution Sandbox（独立只读角色）；事务题使用一次性隔离库 | 仅在此执行 |

```
┌─────────────┐     Prisma      ┌──────────────────────┐
│  NestJS API │────────────────▶│ Platform Database     │  ← 用户 SQL 永不进入
│  Judge      │  读题目/写结果   │ (users/problems/...)  │
└─────┬───────┘                 └──────────────────────┘
      │ 入队(Redis/BullMQ)
┌─────▼───────┐  只读角色/沙箱   ┌──────────────────────┐
│ SQL Sandbox │────────────────▶│ Practice Database     │  ← 用户 SQL 唯一执行地
└─────────────┘                 │ (ecom/saas/ins/...)   │
                                └──────────────────────┘
```

### 1.2 设计原则

1. **主键策略**：Platform 表使用 `BIGSERIAL` 自增整型主键（Prisma `@default(autoincrement()) @db.BigInt`），对外暴露用 `slug` / `ulid` 等稳定标识；Practice 表使用 `BIGSERIAL` 主键 + 业务编号唯一键。
2. **金额一律 `NUMERIC`**：练习数据中所有金额（订单、支付、退款、账单、保费、赔款）使用 `NUMERIC(14,2)` 及以上精度，判题按精确数值比较（PRD 7.4）。
3. **时间一律 `TIMESTAMPTZ`**：所有时间存 UTC，API 输出 ISO 8601（PRD 9.8）；用户时区仅是展示偏好。
4. **枚举双层约束**：Platform 枚举用 PostgreSQL `ENUM` 类型（Prisma enum 映射）；Practice 数据集中状态类字段用 `TEXT + CHECK`，便于逐数据集演进。
5. **判题可复现性**：`submissions` 冗余记录判题时刻的 `dataset_version_id`、`problem_version`、`judge_version`（PRD 5.6 / 16.3），历史结果永远可追溯。
6. **隐藏测试保护**：隐藏用例的期望结果只存服务端库表，任何面向普通用户的 API 序列化层禁止输出该列（配合行级权限视图，见 §7.3）。
7. **软删除与归档**：题目用 `status=archived` 归档而非物理删除，保证历史提交外键完整。
8. **审计不可变**：`audit_logs` 只插入不更新；管理员敏感操作必须留痕（PRD 2.4 / 5.12）。
9. **命名规范**：表名/列名 `snake_case` 复数表名；索引 `idx_<table>_<cols>`；唯一约束 `uq_<table>_<cols>`；外键 `fk_<table>_<ref>`；检查约束 `ck_<table>_<rule>`。

### 1.3 PRD 需求 → 表映射总览

| PRD 章节 | 需求 | 承载表 |
|---|---|---|
| 2.1–2.4 用户角色权限 | 用户、RBAC、会话 | `users` `roles` `user_roles` `refresh_tokens` |
| 5.5–5.6 题库 | 题目、分类、知识点、数据集版本 | `problems` `categories` `tags` `problem_categories` `problem_tags` `datasets` `dataset_versions` |
| 5.6/7.x 判题 | 提交、用例、结果 | `submissions` `test_cases` `test_case_results` |
| 5.4/5.10 进度 | 题目进度 | `user_problem_progress` |
| 5.8 课程 | 课程、章节、学习进度 | `courses` `lessons` `user_lesson_progress` |
| 5.9 挑战 | 挑战与进度 | `challenges` `challenge_problems` `user_challenge_progress` |
| 5.7 Playground | 查询历史（可选，P1） | `playground_queries` |
| 5.12/E 审计 | 管理审计 | `audit_logs` |
| 8.3 业务数据 | 电商/支付/库存/SaaS/保险 | Practice 库 `ecom` `saas` `insurance` `hr` 模式 |
| 12 指标 | Dashboard/Progress 统计 | 由 `submissions` + `user_problem_progress` 聚合（物化视图可选） |

---

## 2. Platform Database — Prisma Schema

> 本章 Schema 取自 kimi 方案（26 个 model、12 个枚举，含逐用例判题结果表 `submission_test_results`、提交幂等键、`citext` 邮箱唯一、Refresh Token 轮换会话等最细建模），替代 qianwen 基线的原第 2 章；原第 2 章内容已完整存档于附录 A。术语对照：本章 `sessions` 模型（Refresh Token 轮换会话）对应第 3 章 DDL 与第 5 章图中的物理表 `refresh_tokens`，建库时二选一统一命名即可。
> 文件位置建议：`apps/api/prisma/schema.prisma`。Prisma 仅访问 Platform Database。

```prisma
// apps/api/prisma/schema.prisma
// SQL Mastery — Platform Database Schema
// 注意：本 Schema 绝不用于 Practice Database；用户 SQL 不经过 Prisma。

generator client {
  provider = "prisma-client-js"
}

datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}

// ----------------------------- Enums ------------------------------

enum UserStatus {
  ACTIVE
  DISABLED
}

enum RoleName {
  USER
  ADMIN
}

enum Difficulty {
  BASIC
  INTERMEDIATE
  ADVANCED
}

enum ContentStatus {
  DRAFT
  PUBLISHED
  ARCHIVED
}

enum ScenarioType {
  ECOMMERCE
  PAYMENT
  INVENTORY
  SAAS
  INSURANCE
}

enum DatasetVersionStatus {
  DRAFT
  READY
  DEPRECATED
}

enum TestCaseVisibility {
  PUBLIC
  HIDDEN
}

enum CompareMode {
  UNORDERED_ROWS // 多重集合比较，保留重复行，忽略行序（PRD §7.3）
  ORDERED_ROWS   // 严格按指定列有序比较
  TOLERANCE      // 数值容差比较（结合 problems.numeric_tolerance）
}

enum SubmissionStatus {
  QUEUED
  RUNNING
  ACCEPTED
  WRONG_ANSWER
  RUNTIME_ERROR
  SYSTEM_ERROR
  CANCELLED
}

enum ProblemProgressStatus {
  ATTEMPTED
  ACCEPTED
}

enum TestResultStatus {
  PASSED
  FAILED
  CASE_ERROR
}

// --------------------------- Identity -----------------------------

model User {
  id              String     @id @default(uuid()) @db.Uuid
  email           String     @unique @db.Citext
  name            String     @db.VarChar(64)
  passwordHash    String     @map("password_hash")
  timezone        String     @default("UTC")
  status          UserStatus @default(ACTIVE)
  emailVerifiedAt DateTime?  @map("email_verified_at") @db.Timestamptz(6)
  lastLoginAt     DateTime?  @map("last_login_at") @db.Timestamptz(6)
  createdAt       DateTime   @default(now()) @map("created_at") @db.Timestamptz(6)
  updatedAt       DateTime   @updatedAt @map("updated_at") @db.Timestamptz(6)

  sessions               Session[]
  roles                  UserRole[]
  submissions            Submission[]
  problemProgress        UserProblemProgress[]
  lessonProgress         UserLessonProgress[]
  challenges             UserChallenge[]
  challengeTasksProgress UserChallengeTask[]
  playgroundQueries      UserPlaygroundQuery[]
  auditLogs              AuditLog[]
  createdProblems        Problem[]             @relation("ProblemCreatedBy")
  updatedProblems        Problem[]             @relation("ProblemUpdatedBy")

  @@map("users")
}

model Session {
  id               String    @id @default(uuid()) @db.Uuid
  userId           String    @map("user_id") @db.Uuid
  refreshTokenHash String    @unique @map("refresh_token_hash")
  expiresAt        DateTime  @map("expires_at") @db.Timestamptz(6)
  revokedAt        DateTime? @map("revoked_at") @db.Timestamptz(6)
  ip               String?   @db.Inet
  userAgent        String?   @map("user_agent")
  createdAt        DateTime  @default(now()) @map("created_at") @db.Timestamptz(6)

  user User @relation(fields: [userId], references: [id], onDelete: Cascade)

  @@index([userId, revokedAt])
  @@map("sessions")
}

model Role {
  id        String   @id @default(uuid()) @db.Uuid
  name      RoleName @unique
  createdAt DateTime @default(now()) @map("created_at") @db.Timestamptz(6)
  updatedAt DateTime @updatedAt @map("updated_at") @db.Timestamptz(6)

  users UserRole[]

  @@map("roles")
}

model UserRole {
  userId    String   @map("user_id") @db.Uuid
  roleId    String   @map("role_id") @db.Uuid
  createdAt DateTime @default(now()) @map("created_at") @db.Timestamptz(6)

  user User @relation(fields: [userId], references: [id], onDelete: Cascade)
  role Role @relation(fields: [roleId], references: [id], onDelete: Cascade)

  @@id([userId, roleId])
  @@index([roleId, userId])
  @@map("user_roles")
}

// ------------------------- Catalog / Taxonomy ---------------------

model Category {
  id          String   @id @default(uuid()) @db.Uuid
  slug        String   @unique
  name        String
  description String?
  sortOrder   Int      @default(0) @map("sort_order")
  createdAt   DateTime @default(now()) @map("created_at") @db.Timestamptz(6)
  updatedAt   DateTime @updatedAt @map("updated_at") @db.Timestamptz(6)

  problems ProblemCategory[]

  @@map("categories")
}

model ProblemCategory {
  problemId  String   @map("problem_id") @db.Uuid
  categoryId String   @map("category_id") @db.Uuid
  createdAt  DateTime @default(now()) @map("created_at") @db.Timestamptz(6)

  problem  Problem  @relation(fields: [problemId], references: [id], onDelete: Cascade)
  category Category @relation(fields: [categoryId], references: [id], onDelete: Cascade)

  @@id([problemId, categoryId])
  @@index([categoryId, problemId])
  @@map("problem_categories")
}

model Tag {
  id          String   @id @default(uuid()) @db.Uuid
  slug        String   @unique
  name        String
  description String?
  createdAt   DateTime @default(now()) @map("created_at") @db.Timestamptz(6)
  updatedAt   DateTime @updatedAt @map("updated_at") @db.Timestamptz(6)

  problems ProblemTag[]

  @@map("tags")
}

model ProblemTag {
  problemId String   @map("problem_id") @db.Uuid
  tagId     String   @map("tag_id") @db.Uuid
  createdAt DateTime @default(now()) @map("created_at") @db.Timestamptz(6)

  problem Problem @relation(fields: [problemId], references: [id], onDelete: Cascade)
  tag     Tag     @relation(fields: [tagId], references: [id], onDelete: Cascade)

  @@id([problemId, tagId])
  @@index([tagId, problemId])
  @@map("problem_tags")
}

// ----------------------------- Datasets ---------------------------

model Dataset {
  id           String         @id @default(uuid()) @db.Uuid
  slug         String         @unique
  name         String
  description  String?
  scenarioType ScenarioType   @map("scenario_type")
  createdAt    DateTime       @default(now()) @map("created_at") @db.Timestamptz(6)
  updatedAt    DateTime       @updatedAt @map("updated_at") @db.Timestamptz(6)

  versions DatasetVersion[]

  @@map("datasets")
}

model DatasetVersion {
  id                String                 @id @default(uuid()) @db.Uuid
  datasetId         String                 @map("dataset_id") @db.Uuid
  version           Int
  seedScriptVersion String                 @map("seed_script_version")
  practiceSchema    String                 @unique @map("practice_schema_name")
  checksum          String
  status            DatasetVersionStatus   @default(DRAFT)
  notes             String?
  createdAt         DateTime               @default(now()) @map("created_at") @db.Timestamptz(6)
  updatedAt         DateTime               @updatedAt @map("updated_at") @db.Timestamptz(6)

  dataset            Dataset              @relation(fields: [datasetId], references: [id], onDelete: Restrict)
  problems           Problem[]
  submissions        Submission[]
  playgroundQueries  UserPlaygroundQuery[]

  @@unique([datasetId, version])
  @@map("dataset_versions")
}

// ----------------------------- Problems ---------------------------

model Problem {
  id                 String        @id @default(uuid()) @db.Uuid
  slug               String        @unique
  problemNumber      Int           @unique @map("problem_number")
  title              String
  difficulty         Difficulty
  description        String
  businessContext    String?       @map("business_context")
  requirements       Json
  expectedColumns    Json          @map("expected_columns")
  hints              Json?
  explanation        String?
  starterSql         String?       @map("starter_sql")
  datasetVersionId   String        @map("dataset_version_id") @db.Uuid
  timeLimitMs        Int           @default(5000) @map("time_limit_ms")
  rowLimit           Int           @default(1000) @map("row_limit")
  orderRequired      Boolean       @default(false) @map("order_required")
  strictColumnNames  Boolean       @default(true) @map("strict_column_names")
  numericTolerance   Decimal?      @map("numeric_tolerance") @db.Decimal(19, 4)
  isTransactional    Boolean       @default(false) @map("is_transactional")
  status             ContentStatus @default(DRAFT)
  version            Int           @default(1)
  publishedAt        DateTime?     @map("published_at") @db.Timestamptz(6)
  createdById        String?       @map("created_by") @db.Uuid
  updatedById        String?       @map("updated_by") @db.Uuid
  createdAt          DateTime      @default(now()) @map("created_at") @db.Timestamptz(6)
  updatedAt          DateTime      @updatedAt @map("updated_at") @db.Timestamptz(6)

  datasetVersion DatasetVersion @relation(fields: [datasetVersionId], references: [id], onDelete: Restrict)
  createdBy      User?          @relation("ProblemCreatedBy", fields: [createdById], references: [id], onDelete: SetNull)
  updatedBy      User?          @relation("ProblemUpdatedBy", fields: [updatedById], references: [id], onDelete: SetNull)

  categories     ProblemCategory[]
  tags           ProblemTag[]
  testCases      ProblemTestCase[]
  submissions    Submission[]
  userProgress   UserProblemProgress[]
  lessonLinks    LessonProblemLink[]
  challengeTasks ChallengeTask[]

  @@index([status, difficulty])
  @@index([status, problemNumber])
  @@map("problems")
}

model ProblemTestCase {
  id            String             @id @default(uuid()) @db.Uuid
  problemId     String             @map("problem_id") @db.Uuid
  label         String
  sortOrder     Int                @default(0) @map("sort_order")
  visibility    TestCaseVisibility @default(HIDDEN)
  setupSql      String?            @map("setup_sql")
  expectedQuery String             @map("expected_query")
  compareMode   CompareMode        @default(UNORDERED_ROWS) @map("compare_mode")
  isSample      Boolean            @default(false) @map("is_sample")
  timeoutMs     Int                @default(5000) @map("timeout_ms")
  active        Boolean            @default(true)
  createdAt     DateTime           @default(now()) @map("created_at") @db.Timestamptz(6)
  updatedAt     DateTime           @updatedAt @map("updated_at") @db.Timestamptz(6)

  problem          Problem                 @relation(fields: [problemId], references: [id], onDelete: Restrict)
  perCaseResults   SubmissionTestResult[]

  @@index([problemId, sortOrder])
  @@index([problemId, visibility])
  @@map("problem_test_cases")
}

// ---------------------------- Submissions -------------------------

model Submission {
  id               String           @id @default(uuid()) @db.Uuid
  userId           String           @map("user_id") @db.Uuid
  problemId        String           @map("problem_id") @db.Uuid
  problemVersion   Int              @map("problem_version")
  datasetVersionId String           @map("dataset_version_id") @db.Uuid
  sql              String
  status           SubmissionStatus @default(QUEUED)
  queueJobId       String?          @map("queue_job_id")
  idempotencyKey   String?          @unique @map("idempotency_key")
  clientIp         String?          @map("client_ip") @db.Inet
  startedAt        DateTime?        @map("started_at") @db.Timestamptz(6)
  finishedAt       DateTime?        @map("finished_at") @db.Timestamptz(6)
  durationMs       Int?             @map("duration_ms")
  createdAt        DateTime         @default(now()) @map("created_at") @db.Timestamptz(6)
  updatedAt        DateTime         @updatedAt @map("updated_at") @db.Timestamptz(6)

  user           User             @relation(fields: [userId], references: [id], onDelete: Restrict)
  problem        Problem          @relation(fields: [problemId], references: [id], onDelete: Restrict)
  datasetVersion DatasetVersion   @relation(fields: [datasetVersionId], references: [id], onDelete: Restrict)
  result         SubmissionResult?
  caseResults    SubmissionTestResult[]

  @@index([userId, createdAt(sort: Desc)])
  @@index([problemId, status])
  @@index([status, createdAt])
  @@map("submissions")
}

model SubmissionResult {
  id            String   @id @default(uuid()) @db.Uuid
  submissionId  String   @unique @map("submission_id") @db.Uuid
  passedCount   Int      @default(0) @map("passed_count")
  totalCount    Int      @default(0) @map("total_count")
  verdictSummary Json?   @map("verdict_summary")
  errorType     String?  @map("error_type")
  errorMessage  String?  @map("error_message")
  workerId      String?  @map("worker_id")
  createdAt     DateTime @default(now()) @map("created_at") @db.Timestamptz(6)

  submission Submission @relation(fields: [submissionId], references: [id], onDelete: Cascade)

  @@map("submission_results")
}

model SubmissionTestResult {
  id            String           @id @default(uuid()) @db.Uuid
  submissionId  String           @map("submission_id") @db.Uuid
  testCaseId    String           @map("test_case_id") @db.Uuid
  status        TestResultStatus
  actualSummary Json?            @map("actual_summary")
  durationMs    Int?             @map("duration_ms")
  createdAt     DateTime         @default(now()) @map("created_at") @db.Timestamptz(6)

  submission Submission      @relation(fields: [submissionId], references: [id], onDelete: Cascade)
  testCase   ProblemTestCase @relation(fields: [testCaseId], references: [id], onDelete: Restrict)

  @@unique([submissionId, testCaseId])
  @@map("submission_test_results")
}

model UserProblemProgress {
  userId           String                @map("user_id") @db.Uuid
  problemId        String                @map("problem_id") @db.Uuid
  status           ProblemProgressStatus @default(ATTEMPTED)
  firstAcceptedAt  DateTime?             @map("first_accepted_at") @db.Timestamptz(6)
  lastSubmittedAt  DateTime              @map("last_submitted_at") @db.Timestamptz(6)
  attemptCount     Int                   @default(0) @map("attempt_count")
  acceptedCount    Int                   @default(0) @map("accepted_count")
  bestDurationMs   Int?                  @map("best_duration_ms")
  updatedAt        DateTime              @updatedAt @map("updated_at") @db.Timestamptz(6)

  user    User    @relation(fields: [userId], references: [id], onDelete: Cascade)
  problem Problem @relation(fields: [problemId], references: [id], onDelete: Restrict)

  @@id([userId, problemId])
  @@map("user_problem_progress")
}

// ------------------------------ Courses ---------------------------

model Course {
  id               String        @id @default(uuid()) @db.Uuid
  slug             String        @unique
  title            String
  description      String?
  difficulty       Difficulty
  estimatedMinutes Int?          @map("estimated_minutes")
  status           ContentStatus @default(DRAFT)
  sortOrder        Int           @default(0) @map("sort_order")
  createdAt        DateTime      @default(now()) @map("created_at") @db.Timestamptz(6)
  updatedAt        DateTime      @updatedAt @map("updated_at") @db.Timestamptz(6)

  lessons Lesson[]

  @@map("courses")
}

model Lesson {
  id         String        @id @default(uuid()) @db.Uuid
  courseId   String        @map("course_id") @db.Uuid
  slug       String
  title      String
  contentMd  String        @map("content_md")
  sortOrder  Int           @default(0) @map("sort_order")
  status     ContentStatus @default(DRAFT)
  createdAt  DateTime      @default(now()) @map("created_at") @db.Timestamptz(6)
  updatedAt  DateTime      @updatedAt @map("updated_at") @db.Timestamptz(6)

  course    Course               @relation(fields: [courseId], references: [id], onDelete: Cascade)
  problems  LessonProblemLink[]
  progress  UserLessonProgress[]

  @@unique([courseId, slug])
  @@index([courseId, sortOrder])
  @@map("lessons")
}

model LessonProblemLink {
  lessonId  String   @map("lesson_id") @db.Uuid
  problemId String   @map("problem_id") @db.Uuid
  createdAt DateTime @default(now()) @map("created_at") @db.Timestamptz(6)

  lesson  Lesson  @relation(fields: [lessonId], references: [id], onDelete: Cascade)
  problem Problem @relation(fields: [problemId], references: [id], onDelete: Restrict)

  @@id([lessonId, problemId])
  @@map("lesson_problem_links")
}

model UserLessonProgress {
  userId      String   @map("user_id") @db.Uuid
  lessonId    String   @map("lesson_id") @db.Uuid
  completedAt DateTime @default(now()) @map("completed_at") @db.Timestamptz(6)

  user   User   @relation(fields: [userId], references: [id], onDelete: Cascade)
  lesson Lesson @relation(fields: [lessonId], references: [id], onDelete: Cascade)

  @@id([userId, lessonId])
  @@map("user_lesson_progress")
}

// ----------------------------- Challenges -------------------------

model Challenge {
  id               String        @id @default(uuid()) @db.Uuid
  slug             String        @unique
  title            String
  description      String?
  scenarioType     ScenarioType  @map("scenario_type")
  difficulty       Difficulty
  estimatedMinutes Int?          @map("estimated_minutes")
  sequential       Boolean       @default(false)
  status           ContentStatus @default(DRAFT)
  createdAt        DateTime      @default(now()) @map("created_at") @db.Timestamptz(6)
  updatedAt        DateTime      @updatedAt @map("updated_at") @db.Timestamptz(6)

  tasks  ChallengeTask[]
  users  UserChallenge[]

  @@map("challenges")
}

model ChallengeTask {
  id          String  @id @default(uuid()) @db.Uuid
  challengeId String  @map("challenge_id") @db.Uuid
  problemId   String  @map("problem_id") @db.Uuid
  sortOrder   Int     @map("sort_order")
  required    Boolean @default(true)

  challenge Challenge            @relation(fields: [challengeId], references: [id], onDelete: Cascade)
  problem   Problem              @relation(fields: [problemId], references: [id], onDelete: Restrict)
  progress  UserChallengeTask[]

  @@unique([challengeId, problemId])
  @@index([challengeId, sortOrder])
  @@map("challenge_tasks")
}

model UserChallenge {
  userId      String    @map("user_id") @db.Uuid
  challengeId String    @map("challenge_id") @db.Uuid
  status      String    @default("IN_PROGRESS")
  startedAt   DateTime  @default(now()) @map("started_at") @db.Timestamptz(6)
  completedAt DateTime? @map("completed_at") @db.Timestamptz(6)

  user      User                @relation(fields: [userId], references: [id], onDelete: Cascade)
  challenge Challenge           @relation(fields: [challengeId], references: [id], onDelete: Cascade)
  tasks     UserChallengeTask[]

  @@id([userId, challengeId])
  @@map("user_challenges")
}

model UserChallengeTask {
  userId      String   @map("user_id") @db.Uuid
  taskId      String   @map("task_id") @db.Uuid
  completedAt DateTime @default(now()) @map("completed_at") @db.Timestamptz(6)

  user User         @relation(fields: [userId], references: [id], onDelete: Cascade)
  task ChallengeTask @relation(fields: [taskId], references: [id], onDelete: Cascade)

  @@id([userId, taskId])
  @@map("user_challenge_tasks")
}

// --------------------------- Playground ---------------------------

model UserPlaygroundQuery {
  id               String   @id @default(uuid()) @db.Uuid
  userId           String   @map("user_id") @db.Uuid
  datasetVersionId String   @map("dataset_version_id") @db.Uuid
  sql              String
  rowCount         Int?     @map("row_count")
  durationMs       Int?     @map("duration_ms")
  success          Boolean
  errorMessage     String?  @map("error_message")
  createdAt        DateTime @default(now()) @map("created_at") @db.Timestamptz(6)

  user           User           @relation(fields: [userId], references: [id], onDelete: Cascade)
  datasetVersion DatasetVersion @relation(fields: [datasetVersionId], references: [id], onDelete: Restrict)

  @@index([userId, createdAt(sort: Desc)])
  @@map("user_playground_queries")
}

// ---------------------------- Audit -------------------------------

model AuditLog {
  id          String   @id @default(uuid()) @db.Uuid
  actorId     String?  @map("actor_id") @db.Uuid
  action      String
  resourceType String  @map("resource_type")
  resourceId  String   @map("resource_id")
  summary     Json
  ip          String?  @db.Inet
  createdAt   DateTime @default(now()) @map("created_at") @db.Timestamptz(6)

  actor User? @relation(fields: [actorId], references: [id], onDelete: SetNull)

  @@index([resourceType, resourceId])
  @@index([actorId, createdAt(sort: Desc)])
  @@map("audit_logs")
}
```

> 需要手写补充的迁移（Prisma 尚不覆盖的部分，见第 8 节关键设计决策 D-4）：
>
> ```sql
> -- CHECK 约束（应用层为主，DB 兜底）
> ALTER TABLE problems ADD CONSTRAINT problems_time_limit_check
>   CHECK (time_limit_ms BETWEEN 500 AND 30000);
> ALTER TABLE problems ADD CONSTRAINT problems_row_limit_check
>   CHECK (row_limit BETWEEN 1 AND 10000);
> ALTER TABLE users ADD CONSTRAINT users_name_length_check
>   CHECK (char_length(name) BETWEEN 1 AND 64);
> ALTER TABLE dataset_versions ADD CONSTRAINT dataset_versions_version_check
>   CHECK (version > 0);
> ALTER TABLE submissions ADD CONSTRAINT submissions_finished_check
>   CHECK (finished_at IS NULL OR started_at IS NULL OR finished_at >= started_at);
> -- 发布前置兜底
> ALTER TABLE problems ADD CONSTRAINT problems_published_at_check
>   CHECK (status <> 'PUBLISHED' OR published_at IS NOT NULL);
> ```

---

## 3. Platform Database — PostgreSQL 表结构（DDL）

> Prisma Migration 生成的 SQL 等价物，作为 DBA 审阅基准。全部语句幂等风格省略 `IF NOT EXISTS` 以便审阅，实际迁移由 Prisma 管理。

### 3.0 枚举类型

```sql
CREATE TYPE difficulty_enum      AS ENUM ('EASY','MEDIUM','HARD');
CREATE TYPE problem_status_enum  AS ENUM ('DRAFT','PUBLISHED','ARCHIVED');
CREATE TYPE submission_status_enum AS ENUM
  ('queued','running','accepted','wrong_answer','runtime_error','system_error','cancelled');
CREATE TYPE user_role_key_enum   AS ENUM ('USER','ADMIN');
CREATE TYPE test_case_kind_enum  AS ENUM ('SAMPLE','HIDDEN','EDGE');
CREATE TYPE compare_mode_enum    AS ENUM ('ORDERED','MULTISET');
CREATE TYPE challenge_scene_enum AS ENUM ('ECOMMERCE','PAYMENT','INVENTORY','SAAS','INSURANCE','MIXED');
CREATE TYPE challenge_prog_enum  AS ENUM ('IN_PROGRESS','COMPLETED');
CREATE TYPE dataset_health_enum  AS ENUM ('HEALTHY','DEGRADED','BROKEN');
```

### 3.1 用户 / 权限 / 会话

```sql
CREATE TABLE users (
  id              BIGSERIAL PRIMARY KEY,
  email           VARCHAR(255) NOT NULL,
  password_hash   VARCHAR(255) NOT NULL,
  name            VARCHAR(100) NOT NULL,
  avatar_url      TEXT,
  role            user_role_key_enum NOT NULL DEFAULT 'USER',
  timezone        VARCHAR(64) NOT NULL DEFAULT 'UTC',
  editor_settings JSONB,
  is_active       BOOLEAN NOT NULL DEFAULT TRUE,
  last_login_at   TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_users_email UNIQUE (email),                -- 规范化后唯一（PRD 5.2）
  CONSTRAINT ck_users_name CHECK (char_length(name) BETWEEN 1 AND 100),
  CONSTRAINT ck_users_editor CHECK (editor_settings IS NULL OR jsonb_typeof(editor_settings) = 'object')
);
CREATE INDEX idx_users_active ON users (is_active) WHERE is_active = FALSE; -- 禁用账号筛查

CREATE TABLE roles (
  id         BIGSERIAL PRIMARY KEY,
  key        VARCHAR(50) NOT NULL UNIQUE,
  name       VARCHAR(100) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE user_roles (
  user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_id    BIGINT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  granted_by BIGINT REFERENCES users(id),
  granted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, role_id)
);

CREATE TABLE refresh_tokens (
  id         BIGSERIAL PRIMARY KEY,
  user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash CHAR(64) NOT NULL,
  family_id  UUID NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  user_agent VARCHAR(255),
  ip         INET,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_rt_hash UNIQUE (token_hash),
  CONSTRAINT ck_rt_expiry CHECK (expires_at > created_at)
);
CREATE INDEX idx_sessions_user_exp ON refresh_tokens (user_id, expires_at);
```

### 3.2 题库域

```sql
CREATE TABLE categories (
  id         BIGSERIAL PRIMARY KEY,
  slug       VARCHAR(100) NOT NULL UNIQUE,
  name       VARCHAR(100) NOT NULL,
  parent_id  BIGINT REFERENCES categories(id) ON DELETE SET NULL,
  sort_order INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_cat_not_self CHECK (parent_id IS NULL OR parent_id <> id)
);
CREATE INDEX idx_categories_parent ON categories (parent_id);

CREATE TABLE tags (
  id         BIGSERIAL PRIMARY KEY,
  slug       VARCHAR(100) NOT NULL UNIQUE,
  name       VARCHAR(100) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE datasets (
  id              BIGSERIAL PRIMARY KEY,
  slug            VARCHAR(100) NOT NULL UNIQUE,
  name            VARCHAR(150) NOT NULL,
  description     TEXT,
  practice_schema VARCHAR(63) NOT NULL,       -- Practice 库 schema 名（标识符规则，见 §5.4）
  is_public       BOOLEAN NOT NULL DEFAULT TRUE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE dataset_versions (
  id                BIGSERIAL PRIMARY KEY,
  dataset_id        BIGINT NOT NULL REFERENCES datasets(id),
  version           INT NOT NULL,
  init_script_hash  CHAR(64),
  table_manifest    JSONB NOT NULL,
  row_count_estimate JSONB,
  health_status     dataset_health_enum NOT NULL DEFAULT 'HEALTHY',
  is_active         BOOLEAN NOT NULL DEFAULT TRUE,
  created_by        BIGINT REFERENCES users(id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_dataset_versions UNIQUE (dataset_id, version),
  CONSTRAINT ck_dsv_version CHECK (version >= 1),
  CONSTRAINT ck_dsv_manifest CHECK (jsonb_typeof(table_manifest) = 'array')
);
CREATE INDEX idx_dsv_dataset_active ON dataset_versions (dataset_id, is_active);

CREATE TABLE problems (
  id                 BIGSERIAL PRIMARY KEY,
  problem_number     INT NOT NULL,
  slug               VARCHAR(150) NOT NULL,
  title              VARCHAR(200) NOT NULL,
  difficulty         difficulty_enum NOT NULL,
  status             problem_status_enum NOT NULL DEFAULT 'DRAFT',
  version            INT NOT NULL DEFAULT 1,
  judge_version      INT NOT NULL DEFAULT 1,
  description        TEXT NOT NULL,           -- 含业务背景/任务/输出/排序/边界（PRD 6.2）
  hints              JSONB,
  explanation        TEXT,
  starter_sql        TEXT,
  time_limit_ms      INT NOT NULL DEFAULT 5000,
  row_limit          INT NOT NULL DEFAULT 200,
  max_response_bytes INT NOT NULL DEFAULT 262144,
  is_transactional   BOOLEAN NOT NULL DEFAULT FALSE,
  show_test_case_count BOOLEAN NOT NULL DEFAULT TRUE,
  dataset_id         BIGINT NOT NULL REFERENCES datasets(id),
  dataset_version_id BIGINT REFERENCES dataset_versions(id),
  published_at       TIMESTAMPTZ,
  created_by         BIGINT REFERENCES users(id),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_problems_number UNIQUE (problem_number),
  CONSTRAINT uq_problems_slug   UNIQUE (slug),
  CONSTRAINT ck_prob_limits CHECK (time_limit_ms BETWEEN 100 AND 60000
                                   AND row_limit BETWEEN 1 AND 5000
                                   AND max_response_bytes BETWEEN 1024 AND 1048576),
  CONSTRAINT ck_prob_version  CHECK (version >= 1 AND judge_version >= 1),
  -- 发布态必须有发布时间；数据集版本若指定必须属于同一数据集（跨表条件由触发器兜底，见 §6.4）
  CONSTRAINT ck_prob_published CHECK (status <> 'PUBLISHED' OR published_at IS NOT NULL)
);
CREATE INDEX idx_problems_list    ON problems (status, difficulty, problem_number);
CREATE INDEX idx_problems_dataset ON problems (dataset_id);
CREATE INDEX idx_problems_updated ON problems (updated_at DESC);
CREATE INDEX idx_problems_title_trgm ON problems USING GIN (title gin_trgm_ops); -- 搜索框模糊匹配（需 pg_trgm）

CREATE TABLE problem_categories (
  problem_id  BIGINT NOT NULL REFERENCES problems(id) ON DELETE CASCADE,
  category_id BIGINT NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  PRIMARY KEY (problem_id, category_id)
);
CREATE INDEX idx_pc_category ON problem_categories (category_id);

CREATE TABLE problem_tags (
  problem_id BIGINT NOT NULL REFERENCES problems(id) ON DELETE CASCADE,
  tag_id     BIGINT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (problem_id, tag_id)
);
CREATE INDEX idx_pt_tag ON problem_tags (tag_id);
```

### 3.3 判题域

```sql
CREATE TABLE test_cases (
  id                  BIGSERIAL PRIMARY KEY,
  problem_id          BIGINT NOT NULL REFERENCES problems(id) ON DELETE CASCADE,
  name                VARCHAR(150) NOT NULL,
  kind                test_case_kind_enum NOT NULL DEFAULT 'HIDDEN',
  init_sql            TEXT,
  expected_columns    JSONB NOT NULL,
  expected_rows       JSONB NOT NULL,          -- 仅服务端可读（视图脱敏，见 §7.3）
  compare_mode        compare_mode_enum NOT NULL DEFAULT 'MULTISET',
  require_column_names BOOLEAN NOT NULL DEFAULT TRUE,
  numeric_tolerance   DOUBLE PRECISION,
  is_sort_sensitive   BOOLEAN,
  dataset_version_id  BIGINT REFERENCES dataset_versions(id),
  sort_order          INT NOT NULL DEFAULT 0,
  is_active           BOOLEAN NOT NULL DEFAULT TRUE,
  created_by          BIGINT REFERENCES users(id),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_tc_columns CHECK (jsonb_typeof(expected_columns) = 'array'),
  CONSTRAINT ck_tc_rows    CHECK (jsonb_typeof(expected_rows) = 'array'),
  CONSTRAINT ck_tc_tol     CHECK (numeric_tolerance IS NULL OR numeric_tolerance >= 0),
  -- ORDERED 比较必须声明排序敏感（PRD 7.3 一致性约束）
  CONSTRAINT ck_tc_sort_consistency CHECK (compare_mode <> 'ORDERED' OR is_sort_sensitive IS NOT NULL)
);
CREATE INDEX idx_tc_problem ON test_cases (problem_id, is_active, sort_order);

CREATE TABLE submissions (
  id                 BIGSERIAL PRIMARY KEY,
  user_id            BIGINT NOT NULL REFERENCES users(id),
  problem_id         BIGINT NOT NULL REFERENCES problems(id),
  problem_version    INT NOT NULL,
  judge_version      INT NOT NULL,
  dataset_version_id BIGINT REFERENCES dataset_versions(id),
  code               TEXT NOT NULL,
  status             submission_status_enum NOT NULL DEFAULT 'queued',
  passed_count       INT NOT NULL DEFAULT 0,
  total_count        INT NOT NULL DEFAULT 0,
  failed_case_summary JSONB,
  duration_ms        INT,
  queue_job_id       VARCHAR(100),
  attempt            INT NOT NULL DEFAULT 1,
  error_summary      TEXT,
  judged_at          TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_sub_counts CHECK (passed_count >= 0 AND passed_count <= GREATEST(total_count, 1) OR status NOT IN ('accepted','wrong_answer')),
  CONSTRAINT ck_sub_duration CHECK (duration_ms IS NULL OR duration_ms >= 0),
  CONSTRAINT ck_sub_judged   CHECK (status NOT IN ('accepted','wrong_answer','runtime_error') OR judged_at IS NOT NULL)
);
CREATE INDEX idx_sub_user_problem    ON submissions (user_id, problem_id, created_at DESC);
CREATE INDEX idx_sub_status          ON submissions (status, created_at)
  WHERE status IN ('queued','running');                -- 部分索引：监控积压（高频小集合）
CREATE INDEX idx_sub_problem_status  ON submissions (problem_id, status);
CREATE INDEX idx_sub_user_created    ON submissions (user_id, created_at DESC); -- 最近练习/趋势

CREATE TABLE test_case_results (
  id                 BIGSERIAL PRIMARY KEY,
  submission_id      BIGINT NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
  test_case_id       BIGINT NOT NULL REFERENCES test_cases(id),
  passed             BOOLEAN NOT NULL,
  failure_kind       VARCHAR(50),
  user_row_count     INT,
  expected_row_count INT,
  duration_ms        INT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_tcr_sub_case UNIQUE (submission_id, test_case_id) -- 幂等重试防重写（PRD 10.3）
);
CREATE INDEX idx_tcr_case ON test_case_results (test_case_id);
```

### 3.4 进度 / 课程 / 挑战 / 历史 / 审计

```sql
CREATE TABLE user_problem_progress (
  user_id             BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  problem_id          BIGINT NOT NULL REFERENCES problems(id),
  solved              BOOLEAN NOT NULL DEFAULT FALSE,
  first_accepted_at   TIMESTAMPTZ,
  latest_submission_id BIGINT REFERENCES submissions(id) ON DELETE SET NULL,
  best_submission_id  BIGINT REFERENCES submissions(id) ON DELETE SET NULL,
  attempts            INT NOT NULL DEFAULT 0,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, problem_id),
  CONSTRAINT ck_upp_solved CHECK (solved = FALSE OR first_accepted_at IS NOT NULL)
);
CREATE INDEX idx_upp_user_solved ON user_problem_progress (user_id, solved);

CREATE TABLE courses (
  id               BIGSERIAL PRIMARY KEY,
  slug             VARCHAR(150) NOT NULL UNIQUE,
  title            VARCHAR(200) NOT NULL,
  summary          TEXT,
  difficulty       difficulty_enum NOT NULL,
  estimated_minutes INT NOT NULL DEFAULT 0 CHECK (estimated_minutes >= 0),
  status           problem_status_enum NOT NULL DEFAULT 'DRAFT',
  sort_order       INT NOT NULL DEFAULT 0,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_courses_list ON courses (status, sort_order);

CREATE TABLE lessons (
  id              BIGSERIAL PRIMARY KEY,
  course_id       BIGINT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  slug            VARCHAR(150) NOT NULL UNIQUE,
  title           VARCHAR(200) NOT NULL,
  content_markdown TEXT NOT NULL,
  "order"         INT NOT NULL CHECK ("order" >= 1),
  linked_problem_ids BIGINT[] NOT NULL DEFAULT '{}',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_lesson_course_order UNIQUE (course_id, "order")
);
-- 关联题目有效性：数组外键不可用，采用触发器校验（见 §6.4）

CREATE TABLE user_lesson_progress (
  user_id     BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  lesson_id   BIGINT NOT NULL REFERENCES lessons(id) ON DELETE CASCADE,
  completed   BOOLEAN NOT NULL DEFAULT FALSE,
  completed_at TIMESTAMPTZ,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, lesson_id)      -- 重复标记完成只更新不新增（PRD 5.8）
);
CREATE INDEX idx_ulp_lesson ON user_lesson_progress (lesson_id);

CREATE TABLE challenges (
  id               BIGSERIAL PRIMARY KEY,
  slug             VARCHAR(150) NOT NULL UNIQUE,
  title            VARCHAR(200) NOT NULL,
  scenario         TEXT NOT NULL,
  objective        TEXT NOT NULL,
  scene            challenge_scene_enum NOT NULL,
  difficulty       difficulty_enum NOT NULL,
  estimated_minutes INT NOT NULL DEFAULT 0,
  requires_order   BOOLEAN NOT NULL DEFAULT FALSE,
  status           problem_status_enum NOT NULL DEFAULT 'DRAFT',
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_challenges_list ON challenges (status, difficulty);

CREATE TABLE challenge_problems (
  challenge_id BIGINT NOT NULL REFERENCES challenges(id) ON DELETE CASCADE,
  problem_id   BIGINT NOT NULL REFERENCES problems(id),
  "order"      INT NOT NULL,
  is_required  BOOLEAN NOT NULL DEFAULT TRUE,
  PRIMARY KEY (challenge_id, problem_id),
  CONSTRAINT uq_cp_order UNIQUE (challenge_id, "order")
);

CREATE TABLE user_challenge_progress (
  user_id      BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  challenge_id BIGINT NOT NULL REFERENCES challenges(id) ON DELETE CASCADE,
  status       challenge_prog_enum NOT NULL DEFAULT 'IN_PROGRESS',
  started_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  PRIMARY KEY (user_id, challenge_id),
  CONSTRAINT ck_ucp_done CHECK (status <> 'COMPLETED' OR completed_at IS NOT NULL)
);

CREATE TABLE playground_queries (
  id          BIGSERIAL PRIMARY KEY,
  user_id     BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dataset_id  BIGINT NOT NULL,               -- 逻辑引用 datasets(id)（保留策略删除数据集时不级联）
  sql         TEXT NOT NULL,
  success     BOOLEAN NOT NULL,
  row_count   INT,
  truncated   BOOLEAN NOT NULL DEFAULT FALSE,
  duration_ms INT,
  error_kind  VARCHAR(50),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_pgq_user_time ON playground_queries (user_id, created_at DESC);
-- 可选：按月分区 + 定时 DROP 旧分区实现保留策略（PRD 5.7）

CREATE TABLE audit_logs (
  id          BIGSERIAL PRIMARY KEY,
  actor_id    BIGINT REFERENCES users(id),
  action      VARCHAR(100) NOT NULL,
  target_type VARCHAR(50) NOT NULL,
  target_id   BIGINT,
  summary     JSONB NOT NULL,
  ip          INET,
  request_id  VARCHAR(64),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_audit_actor_time ON audit_logs (actor_id, created_at DESC);
CREATE INDEX idx_audit_target     ON audit_logs (target_type, target_id);

---

## 4. Practice Database — 练习业务数据表结构（DDL）

> Practice 库按业务域分 schema：`ecom`（电商/支付/库存/会员）、`saas`（组织/订阅/账单）、`insurance`（保单/理赔）、`hr`（部门/员工）。
> 特点：**面向 SQL 教学的"宽事实 + 清晰命名"建模**，不过度第三范式化压缩（初学者可读），但保持合理外键与约束。
> 每个 schema 对应一个 `datasets.practice_schema`，由 `dataset_versions` 固定版本。
> **沙箱账号 `sandbox_ro` 对这些表只有 SELECT 权限**；DDL/DML 由初始化脚本经管理账号执行。

### 4.1 电商域 `ecom`（核心 20 题 + 中级题主战场）

```sql
CREATE SCHEMA IF NOT EXISTS ecom;
SET search_path TO ecom;

-- 注意：ecom.users 是"商城顾客"，与 Platform 平台账号无任何关系，仅同名（PRD 8.3）
CREATE TABLE users (
  user_id       BIGSERIAL PRIMARY KEY,
  email         VARCHAR(255) NOT NULL UNIQUE,
  full_name     VARCHAR(150) NOT NULL,
  gender        VARCHAR(10) CHECK (gender IN ('M','F','O') OR gender IS NULL),
  city          VARCHAR(100),
  region        VARCHAR(100),
  country       VARCHAR(50) NOT NULL DEFAULT 'AU',
  channel       VARCHAR(30) NOT NULL DEFAULT 'web' CHECK (channel IN ('web','mobile','partner')),
  created_at    TIMESTAMPTZ NOT NULL,
  marketing_opt_in BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE TABLE addresses (
  address_id BIGSERIAL PRIMARY KEY,
  user_id    BIGINT NOT NULL REFERENCES users(user_id),
  label      VARCHAR(30),
  line1      VARCHAR(200) NOT NULL,
  line2      VARCHAR(200),
  city       VARCHAR(100) NOT NULL,
  state      VARCHAR(100),
  postal_code VARCHAR(20),
  country    VARCHAR(50) NOT NULL DEFAULT 'AU',
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_addr_default ON addresses (user_id) WHERE is_default; -- 每人至多一个默认地址

CREATE TABLE categories (
  category_id BIGSERIAL PRIMARY KEY,
  name        VARCHAR(100) NOT NULL,
  parent_id   BIGINT REFERENCES categories(category_id)   -- 自引用层级类目
);

CREATE TABLE products (
  product_id   BIGSERIAL PRIMARY KEY,
  sku          VARCHAR(50) NOT NULL UNIQUE,
  name         VARCHAR(200) NOT NULL,
  category_id  BIGINT REFERENCES categories(category_id),
  brand        VARCHAR(100),
  unit_price   NUMERIC(14,2) NOT NULL CHECK (unit_price >= 0),   -- 金额一律 NUMERIC
  cost_price   NUMERIC(14,2) CHECK (cost_price >= 0),
  currency     CHAR(3) NOT NULL DEFAULT 'AUD',
  is_active    BOOLEAN NOT NULL DEFAULT TRUE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_products_category ON products (category_id);

CREATE TABLE warehouses (
  warehouse_id BIGSERIAL PRIMARY KEY,
  code         VARCHAR(20) NOT NULL UNIQUE,
  name         VARCHAR(120) NOT NULL,
  city         VARCHAR(100),
  country      VARCHAR(50) NOT NULL DEFAULT 'AU'
);

CREATE TABLE inventory (
  warehouse_id BIGINT NOT NULL REFERENCES warehouses(warehouse_id),
  product_id   BIGINT NOT NULL REFERENCES products(product_id),
  quantity_on_hand     INT NOT NULL DEFAULT 0 CHECK (quantity_on_hand >= 0),
  quantity_reserved    INT NOT NULL DEFAULT 0 CHECK (quantity_reserved >= 0),
  reorder_point        INT CHECK (reorder_point >= 0),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (warehouse_id, product_id),
  CONSTRAINT ck_inv_reserved CHECK (quantity_reserved <= quantity_on_hand)
);

-- 库存流水：append-only，教学“滚动库存/出入库聚合”经典素材
CREATE TABLE inventory_logs (
  log_id      BIGSERIAL PRIMARY KEY,
  warehouse_id BIGINT NOT NULL,
  product_id  BIGINT NOT NULL,
  change_type VARCHAR(20) NOT NULL CHECK (change_type IN ('IN','OUT','ADJUST','RESERVE','RELEASE','TRANSFER_IN','TRANSFER_OUT')),
  quantity_delta INT NOT NULL,              -- 正入负出
  reference   VARCHAR(80),                  -- 关联单号（orders/shipments）
  created_at  TIMESTAMPTZ NOT NULL
);
CREATE INDEX idx_invlog_product_time ON inventory_logs (product_id, created_at);

CREATE TABLE orders (
  order_id      BIGSERIAL PRIMARY KEY,
  order_no      VARCHAR(30) NOT NULL UNIQUE,
  user_id       BIGINT NOT NULL REFERENCES users(user_id),
  status        VARCHAR(20) NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','paid','shipped','delivered','cancelled','refunded')),
  order_source  VARCHAR(20) NOT NULL DEFAULT 'web',
  coupon_code   VARCHAR(50),
  subtotal      NUMERIC(14,2) NOT NULL CHECK (subtotal >= 0),
  discount_amount NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  shipping_fee  NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (shipping_fee >= 0),
  tax_amount    NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (tax_amount >= 0),
  total_amount  NUMERIC(14,2) NOT NULL CHECK (total_amount >= 0),
  ordered_at    TIMESTAMPTZ NOT NULL,
  delivered_at  TIMESTAMPTZ,
  cancelled_at  TIMESTAMPTZ,
  CONSTRAINT ck_order_total CHECK (ABS(total_amount - (subtotal - discount_amount + shipping_fee + tax_amount)) < 0.01),
  CONSTRAINT ck_order_time  CHECK (delivered_at IS NULL OR delivered_at >= ordered_at)
);
CREATE INDEX idx_orders_user_time  ON orders (user_id, ordered_at);      -- RFM/复购
CREATE INDEX idx_orders_status     ON orders (status);
CREATE INDEX idx_orders_ordered_at ON orders (ordered_at);              -- 时序分析

CREATE TABLE order_items (
  item_id     BIGSERIAL PRIMARY KEY,
  order_id    BIGINT NOT NULL REFERENCES orders(order_id) ON DELETE CASCADE,
  product_id  BIGINT NOT NULL REFERENCES products(product_id),
  quantity    INT NOT NULL CHECK (quantity >= 1),
  unit_price  NUMERIC(14,2) NOT NULL CHECK (unit_price >= 0),   -- 下单时价格快照
  line_total  NUMERIC(14,2) NOT NULL CHECK (line_total >= 0),
  created_at  TIMESTAMPTZ NOT NULL,
  CONSTRAINT ck_item_total CHECK (ABS(line_total - quantity * unit_price) < 0.01)
);
CREATE INDEX idx_items_order   ON order_items (order_id);
CREATE INDEX idx_items_product ON order_items (product_id);

CREATE TABLE payments (
  payment_id   BIGSERIAL PRIMARY KEY,
  order_id     BIGINT NOT NULL REFERENCES orders(order_id),
  method       VARCHAR(20) NOT NULL CHECK (method IN ('credit_card','debit_card','paypal','bank_transfer','gift_card')),
  status       VARCHAR(15) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','succeeded','failed','cancelled')),
  amount       NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  currency     CHAR(3) NOT NULL DEFAULT 'AUD',
  paid_at      TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL
);
CREATE INDEX idx_pay_order  ON payments (order_id);
CREATE INDEX idx_pay_status ON payments (status, paid_at);

CREATE TABLE refunds (
  refund_id    BIGSERIAL PRIMARY KEY,
  payment_id   BIGINT NOT NULL REFERENCES payments(payment_id),
  amount       NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  reason       VARCHAR(30) NOT NULL CHECK (reason IN ('not_received','damaged','wrong_item','changed_mind','other')),
  status       VARCHAR(15) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','completed')),
  requested_at TIMESTAMPTZ NOT NULL,
  completed_at TIMESTAMPTZ
);

CREATE TABLE shipments (
  shipment_id  BIGSERIAL PRIMARY KEY,
  order_id     BIGINT NOT NULL REFERENCES orders(order_id),
  carrier      VARCHAR(50) NOT NULL,
  tracking_no  VARCHAR(80),
  status       VARCHAR(20) NOT NULL DEFAULT 'created'
               CHECK (status IN ('created','picked_up','in_transit','out_for_delivery','delivered','exception')),
  shipped_at   TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ
);
CREATE INDEX idx_ship_order ON shipments (order_id);

CREATE TABLE coupons (
  coupon_code    VARCHAR(50) PRIMARY KEY,
  discount_type  VARCHAR(10) NOT NULL CHECK (discount_type IN ('percent','fixed')),
  discount_value NUMERIC(10,2) NOT NULL CHECK (discount_value > 0),
  min_order_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  starts_at      TIMESTAMPTZ NOT NULL,
  expires_at     TIMESTAMPTZ NOT NULL,
  usage_limit    INT,
  used_count     INT NOT NULL DEFAULT 0,
  CONSTRAINT ck_coupon_window CHECK (expires_at > starts_at)
);

CREATE TABLE user_coupons (
  user_id     BIGINT NOT NULL REFERENCES users(user_id),
  coupon_code VARCHAR(50) NOT NULL REFERENCES coupons(coupon_code),
  used_order_id BIGINT REFERENCES orders(order_id),
  acquired_at TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ,
  PRIMARY KEY (user_id, coupon_code)
);

CREATE TABLE reviews (
  review_id  BIGSERIAL PRIMARY KEY,
  product_id BIGINT NOT NULL REFERENCES products(product_id),
  user_id    BIGINT NOT NULL REFERENCES users(user_id),
  rating     SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment    TEXT,
  created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX idx_reviews_product ON reviews (product_id, rating);

CREATE TABLE memberships (
  membership_id BIGSERIAL PRIMARY KEY,
  user_id       BIGINT NOT NULL REFERENCES users(user_id),
  tier          VARCHAR(20) NOT NULL CHECK (tier IN ('bronze','silver','gold','platinum')),
  points        INT NOT NULL DEFAULT 0 CHECK (points >= 0),
  start_date    DATE NOT NULL,
  end_date      DATE,
  CONSTRAINT ck_member_window CHECK (end_date IS NULL OR end_date >= start_date)
);
```

### 4.2 电商扩展表（高级题，PRD 8.3 高级扩展清单）

```sql
-- 用户行为事件：漏斗/留存/Cohort 分析素材
CREATE TABLE user_events (
  event_id   BIGSERIAL PRIMARY KEY,
  user_id    BIGINT REFERENCES users(user_id),
  session_id VARCHAR(64),
  event_name VARCHAR(50) NOT NULL CHECK (event_name IN
    ('page_view','search','view_product','add_to_cart','begin_checkout','purchase')),
  page_path  VARCHAR(300),
  product_id BIGINT,
  event_time TIMESTAMPTZ NOT NULL
);
CREATE INDEX idx_events_user_time ON user_events (user_id, event_time);
CREATE INDEX idx_events_name_time ON user_events (event_name, event_time);

CREATE TABLE product_types (
  type_id   BIGSERIAL PRIMARY KEY,
  type_name VARCHAR(80) NOT NULL UNIQUE,
  attrs     JSONB NOT NULL DEFAULT '{}'      -- 类型差异化属性
);

-- 支付尝试：首次成功率/重试链分析
CREATE TABLE payment_attempts (
  attempt_id   BIGSERIAL PRIMARY KEY,
  payment_id   BIGINT NOT NULL REFERENCES payments(payment_id),
  attempt_no   SMALLINT NOT NULL CHECK (attempt_no >= 1),
  outcome      VARCHAR(12) NOT NULL CHECK (outcome IN ('success','fail','timeout')),
  decline_code VARCHAR(20),
  attempted_at TIMESTAMPTZ NOT NULL,
  UNIQUE (payment_id, attempt_no)
);

CREATE TABLE order_status_history (
  history_id BIGSERIAL PRIMARY KEY,
  order_id   BIGINT NOT NULL REFERENCES orders(order_id),
  from_status VARCHAR(20),
  to_status  VARCHAR(20) NOT NULL,
  changed_at TIMESTAMPTZ NOT NULL,
  UNIQUE (order_id, changed_at)
);
CREATE INDEX idx_osh_order ON order_status_history (order_id, changed_at); -- 各状态停留时长

CREATE TABLE shipment_events (
  event_id    BIGSERIAL PRIMARY KEY,
  shipment_id BIGINT NOT NULL REFERENCES shipments(shipment_id),
  event_type  VARCHAR(30) NOT NULL,
  location    VARCHAR(120),
  event_time  TIMESTAMPTZ NOT NULL
);

-- 库存预占与调拨：事务/并发高级题（is_transactional=true 题目使用独立一次性库执行）
CREATE TABLE inventory_reservations (
  reservation_id BIGSERIAL PRIMARY KEY,
  warehouse_id   BIGINT NOT NULL,
  product_id     BIGINT NOT NULL,
  quantity       INT NOT NULL CHECK (quantity > 0),
  hold_token     UUID NOT NULL UNIQUE,       -- 幂等预占令牌
  expires_at     TIMESTAMPTZ NOT NULL,       -- 超时自动释放
  status         VARCHAR(12) NOT NULL DEFAULT 'held' CHECK (status IN ('held','consumed','released','expired')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE inventory_transfers (
  transfer_id  BIGSERIAL PRIMARY KEY,
  from_wh      BIGINT NOT NULL REFERENCES warehouses(warehouse_id),
  to_wh        BIGINT NOT NULL REFERENCES warehouses(warehouse_id),
  product_id   BIGINT NOT NULL REFERENCES products(product_id),
  quantity     INT NOT NULL CHECK (quantity > 0),
  status       VARCHAR(12) NOT NULL DEFAULT 'in_transit' CHECK (status IN ('in_transit','received','cancelled')),
  initiated_at TIMESTAMPTZ NOT NULL,
  received_at  TIMESTAMPTZ,
  CONSTRAINT ck_transfer_route CHECK (from_wh <> to_wh)
);
```

### 4.3 组织 / 员工 `hr`

```sql
CREATE SCHEMA IF NOT EXISTS hr;
SET search_path TO hr;

CREATE TABLE departments (
  department_id SERIAL PRIMARY KEY,
  name          VARCHAR(100) NOT NULL UNIQUE,
  budget        NUMERIC(14,2) CHECK (budget >= 0)
);

CREATE TABLE employees (
  employee_id   BIGSERIAL PRIMARY KEY,
  full_name     VARCHAR(150) NOT NULL,
  department_id INT REFERENCES departments(department_id),
  manager_id    BIGINT REFERENCES employees(employee_id),  -- 自引用：层级/递归 CTE 经典题
  job_title     VARCHAR(100),
  hire_date     DATE NOT NULL,
  salary        NUMERIC(12,2) NOT NULL CHECK (salary > 0),
  is_active     BOOLEAN NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_emp_dept    ON employees (department_id);
CREATE INDEX idx_emp_manager ON employees (manager_id);
```

### 4.4 SaaS 订阅域 `saas`

```sql
CREATE SCHEMA IF NOT EXISTS saas;
SET search_path TO saas;

CREATE TABLE organizations (
  org_id      BIGSERIAL PRIMARY KEY,
  slug        VARCHAR(100) NOT NULL UNIQUE,
  name        VARCHAR(200) NOT NULL,
  industry    VARCHAR(80),
  country     VARCHAR(50) DEFAULT 'AU',
  created_at  TIMESTAMPTZ NOT NULL
);

CREATE TABLE organization_users (
  org_id     BIGINT NOT NULL REFERENCES organizations(org_id),
  user_email VARCHAR(255) NOT NULL,        -- 练习域内成员标识（与平台账号无关）
  role       VARCHAR(20) NOT NULL CHECK (role IN ('owner','admin','member','billing')),
  joined_at  TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (org_id, user_email)
);

CREATE TABLE plans (
  plan_id     BIGSERIAL PRIMARY KEY,
  code        VARCHAR(50) NOT NULL UNIQUE,   -- starter/pro/business
  name        VARCHAR(100) NOT NULL,
  billing_interval VARCHAR(10) NOT NULL CHECK (billing_interval IN ('month','year')),
  price       NUMERIC(14,2) NOT NULL CHECK (price >= 0),
  seat_limit  INT CHECK (seat_limit IS NULL OR seat_limit > 0),
  features    JSONB NOT NULL DEFAULT '[]'
);

CREATE TABLE subscriptions (
  subscription_id BIGSERIAL PRIMARY KEY,
  org_id          BIGINT NOT NULL REFERENCES organizations(org_id),
  plan_id         BIGINT NOT NULL REFERENCES plans(plan_id),
  status          VARCHAR(15) NOT NULL DEFAULT 'trialing'
                  CHECK (status IN ('trialing','active','past_due','paused','cancelled','expired')),
  seats           INT NOT NULL DEFAULT 1 CHECK (seats >= 1),
  started_at      TIMESTAMPTZ NOT NULL,
  current_period_start TIMESTAMPTZ NOT NULL,
  current_period_end   TIMESTAMPTZ NOT NULL,
  cancelled_at    TIMESTAMPTZ,
  mrr             NUMERIC(14,2) NOT NULL CHECK (mrr >= 0),  -- 预计算列辅助 MRR/ARR 教学（口径见注释）
  CONSTRAINT ck_sub_period CHECK (current_period_end > current_period_start)
);
CREATE INDEX idx_subs_org    ON subscriptions (org_id, status);
CREATE INDEX idx_subs_period ON subscriptions (current_period_start); -- MRR 时间切片

CREATE TABLE subscription_events (
  event_id        BIGSERIAL PRIMARY KEY,
  subscription_id BIGINT NOT NULL REFERENCES subscriptions(subscription_id),
  event_type      VARCHAR(20) NOT NULL CHECK (event_type IN
    ('created','upgraded','downgraded','seat_changed','cancelled','reactivated','expired')),
  old_plan_id     BIGINT REFERENCES plans(plan_id),
  new_plan_id     BIGINT REFERENCES plans(plan_id),
  seats_delta     INT,
  effective_at    TIMESTAMPTZ NOT NULL
);
CREATE INDEX idx_sysevent_sub_time ON subscription_events (subscription_id, effective_at); -- 扩张/收缩 MRR

CREATE TABLE invoices (
  invoice_id      BIGSERIAL PRIMARY KEY,
  subscription_id BIGINT NOT NULL REFERENCES subscriptions(subscription_id),
  invoice_no      VARCHAR(40) NOT NULL UNIQUE,
  period_start    DATE NOT NULL,
  period_end      DATE NOT NULL,
  subtotal        NUMERIC(14,2) NOT NULL,
  tax             NUMERIC(14,2) NOT NULL DEFAULT 0,
  total           NUMERIC(14,2) NOT NULL,
  status          VARCHAR(12) NOT NULL DEFAULT 'open' CHECK (status IN ('draft','open','paid','void','uncollectible')),
  issued_at       TIMESTAMPTZ NOT NULL,
  due_at          TIMESTAMPTZ NOT NULL,
  paid_at         TIMESTAMPTZ,
  CONSTRAINT ck_inv_dates CHECK (period_end >= period_start AND due_at >= issued_at)
);
CREATE INDEX idx_inv_sub_status ON invoices (subscription_id, status);
```

### 4.5 保险域 `insurance`

```sql
CREATE SCHEMA IF NOT EXISTS insurance;
SET search_path TO insurance;

CREATE TABLE insurance_policies (
  policy_id     BIGSERIAL PRIMARY KEY,
  policy_no     VARCHAR(40) NOT NULL UNIQUE,
  holder_name   VARCHAR(150) NOT NULL,
  product_type  VARCHAR(30) NOT NULL CHECK (product_type IN
    ('auto','home','health','travel','life','liability')),
  sum_insured   NUMERIC(16,2) NOT NULL CHECK (sum_insured > 0),
  premium       NUMERIC(14,2) NOT NULL CHECK (premium > 0),
  status        VARCHAR(12) NOT NULL DEFAULT 'active' CHECK (status IN ('quoted','active','lapsed','cancelled','renewed')),
  inception_date DATE NOT NULL,
  expiry_date    DATE NOT NULL,
  region         VARCHAR(80),
  channel        VARCHAR(20) CHECK (channel IN ('direct','broker','online')),
  CONSTRAINT ck_policy_dates CHECK (expiry_date > inception_date)
);
CREATE INDEX idx_pol_type_status ON insurance_policies (product_type, status);

CREATE TABLE policy_renewals (
  renewal_id   BIGSERIAL PRIMARY KEY,
  policy_id    BIGINT NOT NULL REFERENCES insurance_policies(policy_id),
  from_premium NUMERIC(14,2) NOT NULL,
  to_premium   NUMERIC(14,2) NOT NULL,
  renewed_on   DATE NOT NULL,
  outcome      VARCHAR(12) NOT NULL CHECK (outcome IN ('renewed','non_renewed','lapsed'))
);
CREATE INDEX idx_renewal_policy ON policy_renewals (policy_id, renewed_on);

CREATE TABLE insurance_claims (
  claim_id     BIGSERIAL PRIMARY KEY,
  claim_no     VARCHAR(40) NOT NULL UNIQUE,
  policy_id    BIGINT NOT NULL REFERENCES insurance_policies(policy_id),
  claim_type   VARCHAR(30) NOT NULL,
  filed_date   DATE NOT NULL,
  settled_date DATE,
  claimed_amount  NUMERIC(16,2) NOT NULL CHECK (claimed_amount >= 0),
  paid_amount     NUMERIC(16,2) CHECK (paid_amount IS NULL OR paid_amount >= 0),
  status         VARCHAR(15) NOT NULL DEFAULT 'filed'
                 CHECK (status IN ('filed','under_review','approved','paid','rejected','withdrawn')),
  fraud_flag     BOOLEAN NOT NULL DEFAULT FALSE,
  CONSTRAINT ck_claim_dates CHECK (settled_date IS NULL OR settled_date >= filed_date),
  CONSTRAINT ck_claim_paid  CHECK (settled_date IS NULL OR status IN ('paid','rejected','withdrawn'))
);
CREATE INDEX idx_claim_policy ON insurance_claims (policy_id);
CREATE INDEX idx_claim_status ON insurance_claims (status, filed_date); -- Loss Ratio / 理赔时效
```

### 4.6 Practice 库 Schema 与数据集映射

| datasets.slug | practice_schema | 覆盖表 | 建议题号段 |
|---|---|---|---|
| `ecom-core` | `ecom` | users, addresses, categories, products, orders, order_items, payments, coupons… | 1–35 |
| `ecom-analytics` | `ecom` | 上表 + user_events, payment_attempts, order_status_history, reviews, memberships | 36–70 |
| `inventory-ops` | `ecom` | warehouses, inventory, inventory_logs, inventory_reservations, inventory_transfers | 51–80（含事务题） |
| `saas-subscription` | `saas` | organizations, plans, subscriptions, subscription_events, invoices, organization_users | 60–90 |
| `insurance-claims` | `insurance` | insurance_policies, policy_renewals, insurance_claims | 75–100 |
| `org-hr` | `hr` | departments, employees | 21–50（递归 CTE/窗口） |

---

## 5. ERD（实体关系图）

### 5.1 Platform Database 全局 ERD（Mermaid）

```mermaid
erDiagram
    users ||--o{ user_roles : "has"
    roles ||--o{ user_roles : "grants"
    users ||--o{ refresh_tokens : "sessions"
    users ||--o{ submissions : "submits"
    users ||--o{ user_problem_progress : "tracks"
    users ||--o{ user_lesson_progress : "learns"
    users ||--o{ user_challenge_progress : "plays"
    users ||--o{ playground_queries : "runs"
    users ||--o{ audit_logs : "acts"

    categories ||--o{ categories : "parent"
    categories ||--o{ problem_categories : ""
    problems ||--o{ problem_categories : ""
    tags ||--o{ problem_tags : ""
    problems ||--o{ problem_tags : ""

    datasets ||--o{ dataset_versions : "versioned"
    datasets ||--o{ problems : "backs"
    dataset_versions ||--o{ problems : "pinned"
    dataset_versions ||--o{ test_cases : "pins"
    dataset_versions ||--o{ submissions : "executed-on"

    problems ||--o{ test_cases : "defines"
    problems ||--o{ submissions : "targeted"
    submissions ||--o{ test_case_results : "per-case"
    test_cases ||--o{ test_case_results : "compared"
    problems ||--o{ user_problem_progress : "solved?"
    submissions ||--o| user_problem_progress : "best"

    courses ||--o{ lessons : "chapters"
    lessons ||--o{ user_lesson_progress : "completed?"
    challenges ||--o{ challenge_problems : "contains"
    problems ||--o{ challenge_problems : "member"
    challenges ||--o{ user_challenge_progress : "status"
```

### 5.2 核心判题链路（时序 → 表）

```mermaid
flowchart LR
    A[用户 Submit] --> B[(submissions\nstatus=queued)]
    B --> C[BullMQ Worker]
    C --> D[(test_cases\n+ dataset_versions)]
    D --> E[Practice Sandbox 执行]
    E --> F[(test_case_results)]
    F --> G[(submissions\naccepted/wrong_answer/\nruntime_error/system_error)]
    G --> H[(user_problem_progress\nsolved/attempts)]
    H --> I[Dashboard/Progress 聚合]
```

### 5.3 Practice 库域内 ERD（以电商域为主，Mermaid 简图）

```mermaid
erDiagram
    users ||--o{ orders : places
    users ||--o{ addresses : ships-to
    users ||--o{ reviews : writes
    users ||--o{ memberships : holds
    users ||--o{ user_events : generates
    users ||--o{ user_coupons : owns
    coupons ||--o{ user_coupons : redeemed-by
    categories ||--o{ products : classifies
    categories ||--o{ categories : parent
    products ||--o{ order_items : in
    orders ||--o{ order_items : contains
    orders ||--o{ payments : paid-by
    orders ||--o{ shipments : shipped-via
    orders ||--o{ order_status_history : history
    payments ||--o{ refunds : refunded
    payments ||--o{ payment_attempts : retried
    shipments ||--o{ shipment_events : tracked
    warehouses ||--o{ inventory : holds
    products ||--o{ inventory : stocked
    warehouses ||--o{ inventory_logs : logs
    warehouses ||--o{ inventory_reservations : reserves
    warehouses ||--o{ inventory_transfers : "from/to"
    departments ||--o{ employees : employs
    employees ||--o{ employees : manages
    organizations ||--o{ organization_users : members
    organizations ||--o{ subscriptions : subscribes
    plans ||--o{ subscriptions : priced-as
    subscriptions ||--o{ subscription_events : lifecycle
    subscriptions ||--o{ invoices : billed
    insurance_policies ||--o{ insurance_claims : covers
    insurance_policies ||--o{ policy_renewals : renews
```

### 5.4 基数与关系明细表

**Platform Database**

| 主体 | 关系 | 客体 | 基数 | 实现 | 删除策略 |
|---|---|---|---|---|---|
| users | 拥有 | user_roles ↔ roles | M:N | 联结表复合主键 | CASCADE（用户删则授权删） |
| users | 会话 | refresh_tokens | 1:N | FK user_id | CASCADE |
| users | 提交 | submissions | 1:N | FK user_id | RESTRICT（保留判题档案） |
| users | 进度 | user_problem_progress | 1:N | 复合 PK(user,problem) | CASCADE |
| categories | 父子 | categories | 1:N 自引用 | parent_id SET NULL | 父删子提升 |
| problems | 分类 | categories | M:N | problem_categories | CASCADE（题删关联删） |
| problems | 知识点 | tags | M:N | problem_tags | CASCADE |
| datasets | 版本 | dataset_versions | 1:N | UNIQUE(dataset_id,version) | RESTRICT（版本可追溯） |
| problems | 数据集 | datasets / dataset_versions | N:1 / N:1(可空) | 双 FK | RESTRICT |
| problems | 用例 | test_cases | 1:N | FK problem_id | CASCADE |
| submissions | 用例结果 | test_case_results | 1:N | UNIQUE(submission,test_case) | CASCADE |
| user_problem_progress | 最优提交 | submissions | N:1 可空 | best_submission_id SET NULL | 提交清理不断链 |
| courses | 章节 | lessons | 1:N | UNIQUE(course_id,order) | CASCADE |
| lessons | 关联题目 | problems | 1:N 数组 | linked_problem_ids BIGINT[] + 触发器校验 | 应用层软校验 |
| challenges | 子题 | problems | M:N 有序 | challenge_problems(order,is_required) | CASCADE(挑战侧) |

**Practice Database（教学域内关系，均为演示外键，沙箱只读）**

| 主体 | 客体 | 基数 | 说明 |
|---|---|---|---|
| orders | order_items | 1:N | 明细含价格快照，line_total 由 CHECK 守恒 |
| payments | refunds | 1:N | 一支付可多部分退款 |
| inventory | inventory_logs | 1:N | 流水以 (warehouse,product) 复合维度关联 |
| employees | employees | 自引用 | manager_id，递归 CTE 教材 |
| subscriptions | invoices / subscription_events | 1:N | MRR 时间切片、生命周期事件 |
| insurance_policies | insurance_claims / policy_renewals | 1:N | Loss Ratio 素材 |

### 5.5 分模块 ER 小图（并入 gemini 方案）

> 三张分域小图取自 gemini 方案，实体名已对齐本文档表名口径（会话表按基线 DDL 作 `refresh_tokens`，即第 2 章 kimi 版的 `sessions` 模型；课程/挑战关联表对齐为 `lesson_problem_links`、`challenge_tasks`、`user_challenges`），并移除本文档 schema 中不存在的 `user_problem_drafts`。

#### 5.5.1 用户、权限与审计域

```mermaid
erDiagram
    users ||--o{ user_roles : "拥有"
    roles ||--o{ user_roles : "分配给"
    users ||--o{ refresh_tokens : "持有会话"
    users ||--o{ audit_logs : "触发操作"

    users {
        uuid id PK
        string email UK
        string password_hash
        string name
        string timezone
        jsonb editor_preferences
        enum status
        timestamptz created_at
    }
    roles {
        uuid id PK
        string code UK
        string name
    }
    user_roles {
        uuid user_id PK,FK
        uuid role_id PK,FK
        timestamptz assigned_at
    }
    refresh_tokens {
        uuid id PK
        uuid user_id FK
        string token_hash UK
        timestamptz expires_at
        timestamptz revoked_at
    }
    audit_logs {
        uuid id PK
        uuid actor_id FK
        string action
        string entity_type
        string entity_id
        jsonb changes
        string ip_address
        timestamptz created_at
    }
```

#### 5.5.2 题库、数据集与判题域

```mermaid
erDiagram
    datasets ||--o{ dataset_versions : "包含版本"
    dataset_versions ||--o{ problems : "绑定数据集"
    problems ||--o{ problem_categories : "属于"
    categories ||--o{ problem_categories : "包含"
    problems ||--o{ problem_tags : "关联知识点"
    tags ||--o{ problem_tags : "标记"
    problems ||--o{ problem_test_cases : "拥有测试用例"
    problems ||--o{ submissions : "接收提交"
    users ||--o{ submissions : "发起提交"
    submissions ||--|| submission_results : "产生判题摘要"
    users ||--o{ user_problem_progress : "记录做题进度"
    problems ||--o{ user_problem_progress : "对应进度"

    datasets {
        uuid id PK
        string slug UK
        string name
        enum domain
        boolean is_active
    }
    dataset_versions {
        uuid id PK
        uuid dataset_id FK
        string version
        string db_schema_name
        jsonb schema_metadata
        boolean is_published
    }
    problems {
        uuid id PK
        int problem_number UK
        string slug UK
        string title
        enum difficulty
        enum status
        uuid dataset_version_id FK
        int version
        jsonb judge_config
    }
    problem_test_cases {
        uuid id PK
        uuid problem_id FK
        string name
        boolean is_hidden
        int order_index
        text setup_sql
        text expected_sql
        jsonb expected_result
    }
    submissions {
        uuid id PK
        uuid user_id FK
        uuid problem_id FK
        int problem_version
        text sql_code
        enum status
        int execution_time_ms
    }
    submission_results {
        uuid id PK
        uuid submission_id UK,FK
        int passed_cases
        int total_cases
        jsonb case_details
        text error_message
    }
```

#### 5.5.3 课程、挑战与 Playground 域

```mermaid
erDiagram
    courses ||--o{ lessons : "包含章节"
    lessons ||--o{ lesson_problem_links : "关联练习题"
    problems ||--o{ lesson_problem_links : "被引用"
    users ||--o{ user_lesson_progress : "学习章节"
    lessons ||--o{ user_lesson_progress : "章节进度"

    challenges ||--o{ challenge_tasks : "包含任务"
    problems ||--o{ challenge_tasks : "作为任务"
    users ||--o{ user_challenges : "参与挑战"
    challenges ||--o{ user_challenges : "挑战进度"

    users ||--o{ user_playground_queries : "执行自由查询"
    dataset_versions ||--o{ user_playground_queries : "基于数据集"

    courses {
        uuid id PK
        string slug UK
        string title
        enum difficulty
        enum status
    }
    lessons {
        uuid id PK
        uuid course_id FK
        string slug
        string title
        int order_index
    }
    challenges {
        uuid id PK
        string slug UK
        string title
        enum domain
        enum difficulty
        boolean is_sequential
        enum status
    }
```

---

## 6. 索引设计

### 6.1 索引清单（Platform，按查询场景）

| # | 索引 | 表(列) | 服务的 API/页面 | 类型 |
|---|---|---|---|---|
| 1 | uq_users_email | users(email) | 登录、注册查重 | UNIQUE |
| 2 | idx_problems_list | problems(status,difficulty,problem_number) | `GET /problems` 默认筛选+排序 | B-tree 复合 |
| 3 | idx_problems_slug | problems(slug) UNIQUE | `GET /problems/:slug` | UNIQUE |
| 4 | idx_problems_title_trgm | problems(title) GIN(trgm) | 搜索框模糊搜索 | GIN |
| 5 | idx_pc_category / idx_pt_tag | 联结表反查列 | 分类/知识点筛选（多筛选 AND） | B-tree |
| 6 | idx_sub_user_problem | submissions(user_id,problem_id,created_at DESC) | 题目详情 Submission History | B-tree 复合 |
| 7 | idx_sub_user_created | submissions(user_id,created_at DESC) | Dashboard 最近练习、7/30 天趋势 | B-tree |
| 8 | idx_sub_status (partial WHERE status IN ('queued','running')) | submissions | 管理后台队列积压监控 | 部分索引 |
| 9 | idx_sub_problem_status | submissions(problem_id,status) | 通过率/失败热题统计 | B-tree |
| 10 | idx_upp_user_solved | user_problem_progress(user_id,solved) | 已完成题目数、状态筛选 | B-tree |
| 11 | uq_tcr_sub_case | test_case_results(submission_id,test_case_id) | Worker 幂等写入 | UNIQUE |
| 12 | idx_dsv_dataset_active | dataset_versions(dataset_id,is_active) | 题目定位 active 版本 | B-tree |
| 13 | idx_courses_list / uq_lesson_course_order | courses/lessons | 课程列表与章节顺序 | B-tree/UNIQUE |
| 14 | idx_pgq_user_time | playground_queries(user_id,created_at DESC) | Playground 历史（按用户隔离） | B-tree |
| 15 | idx_audit_actor_time / idx_audit_target | audit_logs | 管理审计检索 | B-tree |
| 16 | idx_sessions_user_exp | refresh_tokens(user_id,expires_at) | 会话撤销/续期 | B-tree |

### 6.2 索引设计原则

1. **复合索引列序 = 等值列在前、范围/排序列在后**：如 `(user_id, problem_id, created_at DESC)` 同时服务"某题历史"和"最近活动"前缀。
2. **部分索引收窄热点小集合**：`queued/running` 提交占比低但查询频繁（监控），全量索引浪费；同理 `is_active=FALSE` 用户。
3. **覆盖 Dashboard 聚合**：`idx_sub_user_created` 使"最近 N 条提交"走 Index Only Scan（created_at、id 均在索引中）；通过率类聚合可加 `(user_id, status)` INCLUDE (problem_id) 作为 P1 优化。
4. **大表预留分区**：`playground_queries`、`audit_logs`、`submissions`（预计年增百万级）按月 `RANGE (created_at)` 分区为 P2 选项；分区后唯一键需含分区键，届时以 `(submission_id, test_case_id, created_at)` 调整（同时间写入约束可放宽为应用层幂等锁）。
5. **Practice 库索引**：只为"高频题型的正确姿势"建索引（时间、外键、状态），并**故意保留若干无索引列**（如 `orders.channel`）供高级题讲解全表扫描 vs Index Scan。教学环境优先可解释性。
6. **性能目标对照（PRD 10.2）**：题目列表分页 P95 ≤ 500ms 依赖 #2/#4/#5；Dashboard 聚合避免全量扫描依赖 #7/#10；SQL 执行超时由 `statement_timeout` 兜底而非索引。

### 6.3 Practice 库关键索引

| 表(列) | 教学场景 |
|---|---|
| ecom.orders(user_id, ordered_at) | RFM、复购间隔、用户时序 |
| ecom.order_items(order_id) / (product_id) | JOIN 与聚合方向验证 |
| ecom.inventory_logs(product_id, created_at) | 滚动库存窗口函数 |
| saas.subscriptions(org_id, status) / (current_period_start) | MRR 切片 |
| insurance.insurance_claims(status, filed_date) | 理赔时效、Loss Ratio |
| hr.employees(department_id) / (manager_id) | 窗口函数排名、递归 CTE |

### 6.4 特殊约束与触发器

```sql
-- 1) 跨表一致性：problems.dataset_version_id 指定时必须属于 problems.dataset_id
CREATE FUNCTION chk_prob_dataset_version() RETURNS trigger AS $$
BEGIN
  IF NEW.dataset_version_id IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM dataset_versions v
                   WHERE v.id = NEW.dataset_version_id AND v.dataset_id = NEW.dataset_id) THEN
      RAISE EXCEPTION 'dataset_version % does not belong to dataset %',
        NEW.dataset_version_id, NEW.dataset_id;
    END IF;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE CONSTRAINT TRIGGER trg_prob_dataset_version
  AFTER INSERT OR UPDATE ON problems
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION chk_prob_dataset_version();

-- 2) updated_at 自动维护（Prisma @updatedAt 之外的 DB 级兜底，供直接 SQL 操作）
CREATE FUNCTION touch_updated_at() RETURNS trigger AS $$
BEGIN NEW.updated_at = now(); RETURN NEW; END $$ LANGUAGE plpgsql;
-- 对 users/problems/submissions/test_cases/courses/challenges 挂
-- BEFORE UPDATE FOR EACH ROW 触发器（脚本循环创建，略）

-- 3) lessons.linked_problem_ids 有效性（PRD 5.8：引用题目必须存在）
CREATE FUNCTION chk_lesson_problems() RETURNS trigger AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM unnest(NEW.linked_problem_ids) pid
    WHERE NOT EXISTS (SELECT 1 FROM problems p WHERE p.id = pid)) THEN
    RAISE EXCEPTION 'lesson references nonexistent problem';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_lesson_problems BEFORE INSERT OR UPDATE ON lessons
  FOR EACH ROW EXECUTE FUNCTION chk_lesson_problems();

-- 4) 进度守恒（可选，Worker 事务内保证；DB 触发器作最后防线）：
--    submissions 首次转 accepted 时 UPSERT user_problem_progress(solved=TRUE)
--    由应用层事务完成，避免触发器隐蔽副作用；见 §6.5。
```

### 6.5 判题后的进度一致性（应用层事务，非触发器）

Worker 在**单个 Platform 事务**内：

1. `INSERT ... ON CONFLICT (submission_id, test_case_id)` 写 `test_case_results`（幂等，重试不重复计分，PRD 验收 5.12-D）；
2. 更新 `submissions` 终态字段与 `judged_at`；
3. 若终态非 `system_error/cancelled`：`user_problem_progress.attempts += 1`；若 `accepted` 且 `solved=FALSE`：置 `solved=TRUE, first_accepted_at=now()`（同一题多次通过只计一次，PRD 12）。

---

## 7. 约束与关系说明

> 本章取自 kimi 方案第 9 章（外键级联矩阵含逐条理由、唯一性清单、跨库逻辑关联），替代 qianwen 基线的摘要式约束矩阵；基线中仍需要的隐藏用例库侧防线与数据保留策略保留为 7.4/7.5，账号权限模型与指标口径 SQL 已分别由第 3/4 章 DDL、第 8 节及原 7.6 内容承接（原 7.2 账号模型并入下方说明）。

### 7.1 外键级联矩阵

| 父表 | 子表 | 级联 | 理由 |
|---|---|---|---|
| users | sessions / user_roles | `CASCADE` | 账号删除清理会话与授权 |
| users | submissions | `RESTRICT` | 保留历史提交；删除账号需合规流程（见第 8 节关键设计决策 D-6） |
| users | user_problem_progress 等进度表 | `CASCADE` | 进度属于账号，可随之删除 |
| problems | problem_categories / problem_tags | `CASCADE` | 关联随题目 |
| problems | submissions / user_problem_progress / problem_test_cases | `RESTRICT` | **有提交或判题历史的题目不可删除**，只能归档（PRD §6.3） |
| problems | challenge_tasks / lesson_problem_links | `RESTRICT` | 被课程/挑战引用的题目不可删除 |
| dataset_versions | problems / submissions | `RESTRICT` | 被引用的数据版本不可删除，只能 `DEPRECATED` |
| submissions | submission_results / submission_test_results | `CASCADE` | 结果随提交 |
| courses | lessons；lessons | lesson_problem_links / user_lesson_progress | `CASCADE` |
| challenges | challenge_tasks；users | user_challenges / user_challenge_tasks | `CASCADE` |

### 7.2 唯一性约束清单

- `users.email`、`sessions.refresh_token_hash`、`submissions.idempotency_key`
- `problems.slug`、`problems.problem_number`、`dataset_versions(dataset_id, version)`、`dataset_versions.practice_schema_name`
- 关联表复合主键：`user_roles`、`problem_categories`、`problem_tags`、`lesson_problem_links`、`user_lesson_progress`、`user_challenge_tasks`
- `lessons(course_id, slug)`、`challenge_tasks(challenge_id, problem_id)`
- `submission_results.submission_id`、`submission_test_results(submission_id, test_case_id)`

### 7.3 跨库关系（逻辑关联，无物理 FK）

| Platform 表.列 | Practice 对象 | 说明 |
|---|---|---|
| `dataset_versions.practice_schema_name` | Practice DB schema | 应用层据此路由判题/执行 |
| `problems.dataset_version_id` | 同上 | 题目固定数据版本 |
| `submissions.dataset_version_id` | 同上 | 历史提交可复现 |

### 7.4 隐藏测试用例的库侧防线

1. 表侧：`test_cases.expected_rows / init_sql` 仅 `app_platform` 可 SELECT；
2. API 侧（面向用户的只读视图）：

```sql
CREATE VIEW v_public_test_cases AS
SELECT id, problem_id, name, kind, compare_mode, sort_order
FROM test_cases
WHERE kind = 'SAMPLE' AND is_active;   -- 隐藏用例整行不可见
GRANT SELECT ON v_public_test_cases TO app_platform; -- 控制器层只查视图
```

3. 序列化层再设一道 DTO 白名单（双保险，PRD 5.6 验收）。

### 7.5 数据保留与清理策略

| 数据 | 保留 | 手段 |
|---|---|---|
| refresh_tokens | 过期后 30 天可清 | 定时任务 DELETE WHERE expires_at < now()-30d |
| playground_queries | 90 天（PRD 5.7 保留策略） | 分区 DROP 或批删 |
| submissions / results | **永久**（判题档案，PRD 16.3） | 不清理；冷数据可归档表空间 |
| audit_logs | ≥1 年 | 分区 + 归档 |
| 账号删除（若开放） | 用户数据匿名化：email/name 置哈希占位，submissions 保留但脱敏 user 关联 | 软删除流程 |

## 8. 与 PRD 的验收对照（数据库视角）

- [x] 两类数据库物理隔离、Prisma 仅接 Platform（§1.1、§7.4-§7.5 及第 3/4 章 DDL GRANT）
- [x] 判题七态完整建模，system_error 不污染通过率（§2 枚举、§7.6 口径）
- [x] 提交记录锁定题目版本/判题版本/数据集版本，历史可复现（§3.3 submissions 冗余列）
- [x] 隐藏测试数据服务端隔离（§7.5 视图 + 权限）
- [x] 多重集合比较、排序敏感、数值容差按题配置（§3.3 test_cases 列）
- [x] 事务类题专用隔离执行位（problems.is_transactional + §7.4 sandbox_ro/sandbox_txn）
- [x] 完成状态唯一键防重复计数（§3.4 复合 PK；§6.5 事务）
- [x] 审计日志不可变、RBAC、会话轮换支撑（§3.1、§3.4）
- [x] PRD 8.2 全部 17 张核心表 + 8.3 业务表/扩展表齐备（§3、§4）
- [x] 数据集版本化与健康检查字段（§3.2 dataset_versions）

## 9. 演进路线（数据库侧）

| 阶段 | 数据库工作 |
|---|---|
| Phase 0 | Platform 基线迁移；Practice `ecom`/`hr` 两数据集 v1 |
| Phase 2 | 题库域（problems/datasets/test_cases）+ 管理后台写入路径 |
| Phase 3 | `sandbox_ro` 角色、statement_timeout、playground_queries |
| Phase 4 | submissions/test_case_results、BullMQ 幂等键、部分索引上线 |
| Phase 5 | 进度/课程域、user_daily_stats 预聚合评估 |
| Phase 6 | saas/insurance 数据集、事务题一次性容器库、分区策略 |
| Phase 7 | 备份（pgBackRest PITR）、只读副本分流 Dashboard 聚合 |

---

**文档结束** — 本设计覆盖 Prisma Schema、PostgreSQL 表结构、ERD、索引、约束与表关系，并与 PRD v1.0 各章节验收项逐条对齐。
---

## 附录 A：qianwen 基线原 Prisma Schema 存档

> 以下为本版合并前 qianwen 基线的第 2 章原文，保留以供溯源比对；正式使用请以第 2 章（kimi 版）为准。

### A.1 Platform Database — Prisma Schema

> 文件位置：`database/platform/prisma/schema.prisma`
> Prisma 只连接 Platform Database（PRD 11.3）；Practice 数据初始化走 `database/practice/` 下的 SQL 迁移与种子脚本，不经 Prisma 客户端执行用户 SQL。

#### A.1.1 生成器、数据源与枚举

```prisma
generator client {
  provider = "prisma-client-js"
}

datasource db {
  provider = "postgresql"
  url      = env("PLATFORM_DATABASE_URL") // 仅 NestJS / Worker 可达，绝不注入 Sandbox
}

// ---------- 枚举 ----------
enum Difficulty {
  EASY
  MEDIUM
  HARD
}

enum ProblemStatus {
  DRAFT
  PUBLISHED
  ARCHIVED
}

enum SubmissionStatus {
  QUEUED        // 排队中
  RUNNING       // 判题中
  ACCEPTED      // 通过
  WRONG_ANSWER  // 未通过
  RUNTIME_ERROR // 用户 SQL 报错/超时
  SYSTEM_ERROR  // 基础设施异常（不计入用户错误率，PRD 4.4）
  CANCELLED     // 已取消
}

enum UserRoleKey {
  USER
  ADMIN
}

enum TestCaseKind {
  SAMPLE    // 公开样例
  HIDDEN    // 隐藏测试
  EDGE      // 边界/异常（始终隐藏）
}

enum CompareMode {
  ORDERED          // 题目要求排序：有序比较
  MULTISET         // 默认：忽略行序、保留重复行的多重集合比较（PRD 7.3）
}

enum ChallengeScene {
  ECOMMERCE
  PAYMENT
  INVENTORY
  SAAS
  INSURANCE
  MIXED
}

enum ChallengeProgressStatus {
  IN_PROGRESS
  COMPLETED
}

enum DatasetHealth {
  HEALTHY
  DEGRADED
  BROKEN
}
```

#### A.1.2 身份、权限与会话

```prisma
model User {
  id              BigInt    @id @default(autoincrement())
  email           String    @unique(map: "uq_users_email") // 服务端已规范化(去空格+小写)后入库，PRD 5.2
  passwordHash    String    @map("password_hash") @db.VarChar(255) // bcrypt/argon2，禁止明文
  name            String    @db.VarChar(100)
  avatarUrl       String?   @map("avatar_url")
  role            UserRoleKey @default(USER) // 冗余快捷位；细粒度授权见 user_roles（客户端不可改，PRD 5.11）
  timezone        String    @default("UTC") @db.VarChar(64) // IANA 名称，连续学习天数口径用
  editorSettings  Json?     @map("editor_settings") // {theme, fontSize, tabSize}
  isActive        Boolean   @default(true) @map("is_active") // 管理员禁用位（PRD 5.12-E）
  lastLoginAt     DateTime? @map("last_login_at")
  createdAt       DateTime  @default(now()) @map("created_at")
  updatedAt       DateTime  @updatedAt @map("updated_at")

  roles           UserRole[]
  sessions        RefreshToken[]
  submissions     Submission[]
  problemProgress UserProblemProgress[]
  lessonProgress  UserLessonProgress[]
  challengeProgress UserChallengeProgress[]
  playgroundQueries PlaygroundQuery[]
  auditLogs       AuditLog[]           @relation("AuditActor")

  @@index([isActive], map: "idx_users_active")
  @@map("users")
}

model Role {
  id        BigInt   @id @default(autoincrement())
  key       String   @unique @db.VarChar(50) // "user" / "admin" / 预留扩展
  name      String   @db.VarChar(100)
  users     UserRole[]
  createdAt DateTime @default(now()) @map("created_at")

  @@map("roles")
}

model UserRole {
  userId   BigInt @map("user_id")
  roleId   BigInt @map("role_id")
  grantedBy BigInt? @map("granted_by") // 操作管理员，写审计
  grantedAt DateTime @default(now()) @map("granted_at")

  user User @relation(fields: [userId], references: [id], onDelete: Cascade)
  role Role @relation(fields: [roleId], references: [id], onDelete: Cascade)

  @@id([userId, roleId])
  @@map("user_roles")
}

// HttpOnly Cookie 会话的服务端侧：refresh token 只存哈希，支持轮换与撤销（PRD 5.3）
model RefreshToken {
  id          BigInt   @id @default(autoincrement())
  userId      BigInt   @map("user_id")
  tokenHash   String   @unique @map("token_hash") @db.Char(64) // SHA-256 hex
  familyId    String   @map("family_id") @db.Uuid // 同一家族用于重用检测
  expiresAt   DateTime @map("expires_at")
  revokedAt   DateTime? @map("revoked_at")
  userAgent   String?  @map("user_agent") @db.VarChar(255)
  ip          String?  @db.Inet
  createdAt   DateTime @default(now()) @map("created_at")

  user User @relation(fields: [userId], references: [id], onDelete: Cascade)

  @@index([userId, expiresAt], map: "idx_sessions_user_exp")
  @@map("refresh_tokens")
}
```

#### A.1.3 题库域

```prisma
model Category {
  id        BigInt   @id @default(autoincrement())
  slug      String   @unique @db.VarChar(100)
  name      String   @db.VarChar(100)
  parentId  BigInt?  @map("parent_id") // 支持“基础查询/聚合/JOIN/CTE/窗口函数/商业分析”层级
  sortOrder Int      @default(0) @map("sort_order")
  children  Category[] @relation("CategoryTree")
  parent    Category?  @relation("CategoryTree", fields: [parentId], references: [id])
  problems  ProblemCategory[]
  createdAt DateTime @default(now()) @map("created_at")

  @@index([parentId], map: "idx_categories_parent")
  @@map("categories")
}

model Tag {
  id       BigInt   @id @default(autoincrement())
  slug     String   @unique @db.VarChar(100) // 知识点标签：join、window-function、cte ...
  name     String   @db.VarChar(100)
  problems ProblemTag[]
  createdAt DateTime @default(now()) @map("created_at")

  @@map("tags")
}

model Dataset {
  id          BigInt   @id @default(autoincrement())
  slug        String   @unique @db.VarChar(100) // "ecom-core" / "saas-subscription" ...
  name        String   @db.VarChar(150)
  description String?
  practiceSchema String @map("practice_schema") @db.VarChar(63) // Practice 库中的 schema 名
  isPublic    Boolean  @default(true) @map("is_public") // Playground 数据集选择器仅展示 is_public=true（PRD 5.7）
  versions    DatasetVersion[]
  problems    Problem[]
  createdAt   DateTime @default(now()) @map("created_at")

  @@map("datasets")
}

model DatasetVersion {
  id           BigInt   @id @default(autoincrement())
  datasetId    BigInt   @map("dataset_id")
  version      Int      // 同一数据集内递增
  initScriptHash String? @map("init_script_hash") @db.Char(64) // 初始化脚本内容哈希，保证可复现（PRD 8.4）
  tableManifest Json    @map("table_manifest") // 表清单及 schema 元数据快照（Schema Explorer 数据源之一）
  rowCountEstimate Json? @map("row_count_estimate") // 各表行数估算（健康检查）
  healthStatus DatasetHealth @default(HEALTHY) @map("health_status")
  isActive     Boolean  @default(true) @map("is_active") // 仅 active 版本可用于新判题
  createdBy    BigInt?  @map("created_by")
  createdAt    DateTime @default(now()) @map("created_at")

  dataset   Dataset @relation(fields: [datasetId], references: [id])
  problems  Problem[]
  testCases TestCase[]
  submissions Submission[]

  @@unique([datasetId, version], map: "uq_dataset_versions")
  @@index([datasetId, isActive], map: "idx_dsv_dataset_active")
  @@map("dataset_versions")
}

model Problem {
  id             BigInt   @id @default(autoincrement())
  problemNumber  Int      @unique @map("problem_number") // PRD 6.2 题目编号(1-100)
  slug           String   @unique @db.VarChar(150) // /problems/[slug]
  title          String   @db.VarChar(200)
  difficulty     Difficulty
  status         ProblemStatus @default(DRAFT)
  version        Int      @default(1) // 内容版本：描述/判题配置变更即递增，历史提交记录当时版本（PRD 5.6）
  judgeVersion   Int      @default(1) @map("judge_version") // 判题逻辑版本（比较器/用例集）
  description    String   // Markdown：业务背景 business_context、任务、输出字段、排序与边界规则
  hints          Json?    // [{title, body}]，公开提示
  explanation    String?  // 参考解释（判题通过后可见，题目配置决定）
  starterSql     String?  @map("starter_sql")
  timeLimitMs    Int      @default(5000) @map("time_limit_ms") // 语句级超时，题目可覆盖（PRD 10.2）
  rowLimit       Int      @default(200) @map("row_limit") // 返回行数上限
  maxResponseBytes Int    @default(262144) @map("max_response_bytes")
  isTransactional Boolean @default(false) @map("is_transactional") // true => 走一次性隔离库执行（PRD 7.6/16.4）
  showTestCaseCount Boolean @default(true) @map("show_test_case_count")
  datasetId      BigInt   @map("dataset_id")
  datasetVersionId BigInt? @map("dataset_version_id") // 默认锁定版本；NULL=跟随数据集当前 active 版本
  publishedAt    DateTime? @map("published_at")
  createdBy      BigInt?  @map("created_by")
  createdAt      DateTime @default(now()) @map("created_at")
  updatedAt      DateTime @updatedAt @map("updated_at")

  dataset        Dataset        @relation(fields: [datasetId], references: [id])
  datasetVersion DatasetVersion? @relation(fields: [datasetVersionId], references: [id])
  categories     ProblemCategory[]
  tags           ProblemTag[]
  testCases      TestCase[]
  submissions    Submission[]
  progress       UserProblemProgress[]
  challengeProblems ChallengeProblem[]

  @@index([status, difficulty, problemNumber], map: "idx_problems_list") // 列表筛选主路径（PRD 5.5）
  @@index([datasetId], map: "idx_problems_dataset")
  @@index([updatedAt], map: "idx_problems_updated")
  @@map("problems")
}

model ProblemCategory {
  problemId  BigInt @map("problem_id")
  categoryId BigInt @map("category_id")
  problem  Problem  @relation(fields: [problemId], references: [id], onDelete: Cascade)
  category Category @relation(fields: [categoryId], references: [id], onDelete: Cascade)
  @@id([problemId, categoryId])
  @@index([categoryId], map: "idx_pc_category")
  @@map("problem_categories")
}

model ProblemTag {
  problemId BigInt @map("problem_id")
  tagId     BigInt @map("tag_id")
  problem Problem @relation(fields: [problemId], references: [id], onDelete: Cascade)
  tag     Tag     @relation(fields: [tagId], references: [id], onDelete: Cascade)
  @@id([problemId, tagId])
  @@index([tagId], map: "idx_pt_tag") // 知识点通过率统计（PRD 5.10）
  @@map("problem_tags")
}
```

#### A.1.4 判题域

```prisma
model TestCase {
  id           BigInt   @id @default(autoincrement())
  problemId    BigInt   @map("problem_id")
  name         String   @db.VarChar(150)
  kind         TestCaseKind @default(HIDDEN)
  initSql      String?  @map("init_sql") // 用例级附加初始化（叠加在数据集版本之上）；隐藏用例绝不下发
  expectedColumns Json  @map("expected_columns") // [{name, type, nullable}] 列数量/列名/类型基准（PRD 7.2）
  expectedRows   Json   // 期望结果行（二维数组，多重集合语义）
  compareMode    CompareMode @default(MULTISET) @map("compare_mode")
  requireColumnNames Boolean @default(true) @map("require_column_names")
  numericTolerance Float? @map("numeric_tolerance") // 仅浮点题设置（PRD 7.4），NULL=精确比较
  isSortSensitive Boolean? @map("is_sort_sensitive") // 冗余标记，true 时 compareMode 必为 ORDERED
  sortOrder    Int      @default(0) @map("sort_order")
  isActive     Boolean  @default(true) @map("is_active")
  createdBy    BigInt?  @map("created_by")
  createdAt    DateTime @default(now()) @map("created_at")
  updatedAt    DateTime @updatedAt @map("updated_at")

  problem   Problem @relation(fields: [problemId], references: [id], onDelete: Cascade)
  datasetVersion DatasetVersion? @relation(fields: [datasetVersionId], references: [id])
  datasetVersionId BigInt? @map("dataset_version_id") // 用例可固定数据集版本
  results   TestCaseResult[]

  @@index([problemId, isActive, sortOrder], map: "idx_tc_problem")
  @@map("test_cases")
}

model Submission {
  id             BigInt   @id @default(autoincrement())
  userId         BigInt   @map("user_id")
  problemId      BigInt   @map("problem_id")
  problemVersion Int      @map("problem_version")   // 判题当时的题目版本（PRD 5.6 可复现性）
  judgeVersion   Int      @map("judge_version")
  datasetVersionId BigInt? @map("dataset_version_id") // 实际执行所用数据集版本快照
  code           String   // 用户 SQL 原文
  status         SubmissionStatus @default(QUEUED)
  passedCount    Int      @default(0) @map("passed_count")
  totalCount     Int      @default(0) @map("total_count")
  failedCaseSummary Json? @map("failed_case_summary") // 脱敏失败摘要（安全摘要，不含隐藏数据）
  durationMs     Int?     @map("duration_ms") // 判题总耗时
  queueJobId     String?  @map("queue_job_id") @db.VarChar(100) // BullMQ job id，可观测性（PRD 10.5）
  attempt        Int      @default(1) // 系统错误受控重试计数（幂等键的一部分）
  errorSummary   String?  @map("error_summary") // 用户可见错误摘要（脱敏，不泄露堆栈/凭据）
  judgedAt       DateTime? @map("judged_at")
  createdAt      DateTime @default(now()) @map("created_at")
  updatedAt      DateTime @updatedAt @map("updated_at")

  user    User    @relation(fields: [userId], references: [id])
  problem Problem @relation(fields: [problemId], references: [id])
  datasetVersion DatasetVersion? @relation(fields: [datasetVersionId], references: [id])
  results TestCaseResult[]
  bestOf  UserProblemProgress[] @relation("BestSubmission")

  @@index([userId, problemId, createdAt], map: "idx_sub_user_problem") // 提交历史页
  @@index([status, createdAt], map: "idx_sub_status") // 监控队列积压/系统错误
  @@index([problemId, status], map: "idx_sub_problem_status") // 通过率统计
  @@map("submissions")
}

model TestCaseResult {
  id           BigInt  @id @default(autoincrement())
  submissionId BigInt  @map("submission_id")
  testCaseId   BigInt  @map("test_case_id")
  passed       Boolean
  failureKind  String?  @map("failure_kind") @db.VarChar(50) // column_count|column_name|row_count|row_value|duplicate_rows|order|numeric_precision|runtime_error|timeout|system_error
  userRowCount Int?     @map("user_row_count")
  expectedRowCount Int? @map("expected_row_count")
  durationMs   Int?    @map("duration_ms")
  createdAt    DateTime @default(now()) @map("created_at")

  submission Submission @relation(fields: [submissionId], references: [id], onDelete: Cascade)
  testCase   TestCase   @relation(fields: [testCaseId], references: [id])

  @@unique([submissionId, testCaseId], map: "uq_tcr_sub_case") // 幂等重试的防重键
  @@index([testCaseId], map: "idx_tcr_case")
  @@map("test_case_results")
}
```

#### A.1.5 进度、课程与挑战

```prisma
model UserProblemProgress {
  userId         BigInt  @map("user_id")
  problemId      BigInt  @map("problem_id")
  solved         Boolean @default(false) // 至少一条 accepted 提交 => true，且只计一次（PRD 12）
  firstAcceptedAt DateTime? @map("first_accepted_at")
  latestSubmissionId BigInt? @map("latest_submission_id")
  bestSubmissionId   BigInt? @map("best_submission_id")
  attempts         Int     @default(0) // 有效判题次数（排除 system_error/cancelled）
  updatedAt        DateTime @updatedAt @map("updated_at")

  user User @relation(fields: [userId], references: [id], onDelete: Cascade)
  problem Problem @relation(fields: [problemId], references: [id])
  bestSubmission Submission? @relation("BestSubmission", fields: [bestSubmissionId], references: [id])

  @@id([userId, problemId]) // 唯一性保证重复通过不重复计数
  @@index([userId, solved], map: "idx_upp_user_solved") // Dashboard 已完成题目数
  @@map("user_problem_progress")
}

model Course {
  id           BigInt   @id @default(autoincrement())
  slug         String   @unique @db.VarChar(150)
  title        String   @db.VarChar(200)
  summary      String?
  difficulty   Difficulty
  estimatedMinutes Int  @default(0) @map("estimated_minutes")
  status       ProblemStatus @default(DRAFT) // 复用 DRAFT/PUBLISHED/ARCHIVED
  sortOrder    Int      @default(0) @map("sort_order")
  lessons      Lesson[]
  createdAt    DateTime @default(now()) @map("created_at")
  updatedAt    DateTime @updatedAt @map("updated_at")

  @@index([status, sortOrder], map: "idx_courses_list")
  @@map("courses")
}

model Lesson {
  id        BigInt   @id @default(autoincrement())
  courseId  BigInt   @map("course_id")
  slug      String   @unique @db.VarChar(150)
  title     String   @db.VarChar(200)
  contentMarkdown String @map("content_markdown") // Markdown + SQL 代码块
  order     Int      // 章节顺序
  linkedProblemIds BigInt[] @map("linked_problem_ids") // 引用题目必须有效（PRD 5.8，应用层校验 + FK 触发脚本）
  course    Course   @relation(fields: [courseId], references: [id], onDelete: Cascade)
  progress  UserLessonProgress[]
  createdAt DateTime @default(now()) @map("created_at")

  @@unique([courseId, order], map: "uq_lesson_course_order")
  @@map("lessons")
}

model UserLessonProgress {
  userId      BigInt  @map("user_id")
  lessonId    BigInt  @map("lesson_id")
  completed   Boolean @default(false)
  completedAt DateTime? @map("completed_at") // 重复标记完成不重复计数（唯一键保证）
  updatedAt   DateTime @updatedAt @map("updated_at")

  user    User    @relation(fields: [userId], references: [id], onDelete: Cascade)
  lesson  Lesson  @relation(fields: [lessonId], references: [id], onDelete: Cascade)

  @@id([userId, lessonId])
  @@index([lessonId], map: "idx_ulp_lesson")
  @@map("user_lesson_progress")
}

model Challenge {
  id           BigInt   @id @default(autoincrement())
  slug         String   @unique @db.VarChar(150)
  title        String   @db.VarChar(200)
  scenario     String   // 业务背景
  objective    String   // 挑战目标
  scene        ChallengeScene
  difficulty   Difficulty
  estimatedMinutes Int  @default(0) @map("estimated_minutes")
  requiresOrder Boolean @default(false) @map("requires_order") // 子题是否必须按顺序完成（PRD 5.9）
  status       ProblemStatus @default(DRAFT) // 未发布挑战不对普通用户开放
  problems     ChallengeProblem[]
  progress     UserChallengeProgress[]
  createdAt    DateTime @default(now()) @map("created_at")
  updatedAt    DateTime @updatedAt @map("updated_at")

  @@index([status, difficulty], map: "idx_challenges_list")
  @@map("challenges")
}

model ChallengeProblem {
  challengeId BigInt @map("challenge_id")
  problemId   BigInt @map("problem_id")
  order       Int
  isRequired  Boolean @default(true) @map("is_required") // 完成条件=所有必做子题通过（服务端判定）
  challenge Challenge @relation(fields: [challengeId], references: [id], onDelete: Cascade)
  problem   Problem   @relation(fields: [problemId], references: [id])
  @@id([challengeId, problemId])
  @@unique([challengeId, order], map: "uq_cp_order")
  @@map("challenge_problems")
}

model UserChallengeProgress {
  userId       BigInt  @map("user_id")
  challengeId  BigInt  @map("challenge_id")
  status       ChallengeProgressStatus @default(IN_PROGRESS)
  startedAt    DateTime @default(now()) @map("started_at")
  completedAt  DateTime? @map("completed_at")
  user    User      @relation(fields: [userId], references: [id], onDelete: Cascade)
  challenge Challenge @relation(fields: [challengeId], references: [id], onDelete: Cascade)
  @@id([userId, challengeId])
  @@map("user_challenge_progress")
}
```

#### A.1.6 Playground 历史与审计

```prisma
model PlaygroundQuery {
  id        BigInt   @id @default(autoincrement())
  userId    BigInt   @map("user_id")
  datasetId BigInt   @map("dataset_id")
  sql       String
  success   Boolean
  rowCount  Int?     @map("row_count")
  truncated Boolean  @default(false) // 是否因行数上限截断（PRD 5.6-E）
  durationMs Int?    @map("duration_ms")
  errorKind String?  @map("error_kind") @db.VarChar(50) // syntax|forbidden|timeout|permission|resource
  createdAt DateTime @default(now()) @map("created_at")

  user User @relation(fields: [userId], references: [id], onDelete: Cascade)

  @@index([userId, createdAt], map: "idx_pgq_user_time") // 按用户隔离 + 保留策略清理（按时间范围分区可选）
  @@map("playground_queries")
}

model AuditLog {
  id        BigInt   @id @default(autoincrement())
  actorId   BigInt?  @map("actor_id") // 操作者（管理员/系统）
  action    String   @db.VarChar(100) // problem.publish / dataset.rebuild / user.disable / submission.retry ...
  targetType String  @map("target_type") @db.VarChar(50) // problem / dataset_version / user / submission
  targetId  BigInt?  @map("target_id")
  summary   Json     // 变更摘要 diff（不含敏感凭据）
  ip        String?  @db.Inet
  requestId String?  @map("request_id") @db.VarChar(64) // 与 API 请求 ID 关联，可观测性
  createdAt DateTime @default(now()) @map("created_at") // 只插入，不更新不删除

  actor User? @relation("AuditActor", fields: [actorId], references: [id])

  @@index([actorId, createdAt], map: "idx_audit_actor_time")
  @@index([targetType, targetId], map: "idx_audit_target")
  @@map("audit_logs")
}
```

---

