const bcrypt = require("bcrypt");
const { Prisma } = require("@prisma/client");
const prisma = require("../../../config/prismaClient");
const {
  REFRESH_COOKIE,
  LINK_TTL_MS,
  LINK_RESEND_GAP_MS,
  MAX_FAILED_ATTEMPTS,
  LOCK_MS,
  HttpError,
  text,
  isEmail,
  hashToken,
  createVendorTokens,
  verifyRefreshToken,
  createPasswordLink,
  getPasswordPageUrl,
  sendPasswordLink,
  setTokenCookies,
  clearTokenCookies,
} = require("./vendorLogin.helper");

const SALT_ROUNDS = 10;
const MAX_LIMIT = 100;

/** Runs a handler; an HttpError is sent as is, anything else as a 500. */
const handle = (name, handler) => async (req, res) => {
  try {
    await handler(req, res);
  } catch (error) {
    if (error instanceof HttpError) {
      return res
        .status(error.statusCode)
        .json({ success: false, message: error.message });
    }
    console.error(`[vendorLogin.${name}]`, error);
    return res
      .status(500)
      .json({ success: false, message: "Internal Server Error" });
  }
};

/** Validates a new password. bcrypt ignores everything after 72 bytes. */
const assertNewPassword = (password) => {
  if (typeof password !== "string" || password.length < 8) {
    throw new HttpError(400, "Password must be at least 8 characters");
  }
  if (Buffer.byteLength(password) > 72) {
    throw new HttpError(400, "Password cannot be longer than 72 characters");
  }
};

/** Compared when no account matches, so both cases take the same time. */
const dummyHash = bcrypt.hash("no-such-account", SALT_ROUNDS);

/**
 * The login that belongs to an email. Vendor.email is not unique, so an email
 * shared by two vendor logins matches neither.
 */
const findLoginByEmail = async (email) => {
  const logins = await prisma.vendor_login.findMany({
    where: { vendor: { email } },
    include: {
      vendor: { select: { id: true, name: true, email: true, isActive: true } },
    },
    take: 2,
  });
  return logins.length === 1 ? logins[0] : null;
};

/* ------------------------------ staff APIs ------------------------------- */

const VENDOR_FOR_LOGIN = Object.freeze({
  id: true,
  name: true,
  email: true,
  isActive: true,
  vendorLogin: { select: { id: true } },
});

/** Loads a vendor and checks that it can have a login. */
const getVendorForLogin = async (vendorId) => {
  if (!vendorId) throw new HttpError(400, "vendor_id is required");

  const vendor = await prisma.vendor.findUnique({
    where: { id: vendorId },
    select: VENDOR_FOR_LOGIN,
  });
  if (!vendor) throw new HttpError(404, "Vendor not found");
  if (vendor.isActive === false) {
    throw new HttpError(409, "Vendor is deactivated");
  }
  if (!text(vendor.email)) {
    throw new HttpError(409, "Vendor has no email. Add an email first");
  }
  if (!isEmail(vendor.email)) {
    throw new HttpError(
      409,
      "Vendor email is not a single valid email address. Correct it first",
    );
  }

  const sameEmail = await prisma.vendor.findFirst({
    where: { email: vendor.email, id: { not: vendor.id } },
    select: { name: true },
  });
  if (sameEmail) {
    throw new HttpError(
      409,
      `Email is also used by vendor '${sameEmail.name}'. Each login needs its own email`,
    );
  }
  return vendor;
};

/** Mails the link; a mail failure is reported, not thrown. */
const trySendLink = async (vendor, token) => {
  try {
    await sendPasswordLink(vendor, token);
    return true;
  } catch (error) {
    console.error("[vendorLogin.mail]", error);
    return false;
  }
};

/**
 * POST /accounts — staff creates the login of a vendor and the vendor gets a
 * set-password link by email. Body: `vendor_id`.
 *
 * Responses: 201 · 400 · 404 vendor not found · 409 vendor cannot have a login
 */
const createAccount = handle("createAccount", async (req, res) => {
  getPasswordPageUrl();
  const vendor = await getVendorForLogin(text(req.body?.vendor_id));
  if (vendor.vendorLogin) {
    throw new HttpError(409, "Vendor already has a login");
  }

  const { token, data } = createPasswordLink();
  let login;
  try {
    login = await prisma.vendor_login.create({
      data: { ...data, vendor_id: vendor.id, created_by: req.user.id },
      select: { id: true, vendor_id: true, created_at: true },
    });
  } catch (error) {
    // Created by a concurrent request after the check above.
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      throw new HttpError(409, "Vendor already has a login");
    }
    throw error;
  }

  const mailSent = await trySendLink(vendor, token);
  return res.status(201).json({
    success: true,
    message: mailSent
      ? "Vendor login created and set-password link sent"
      : "Vendor login created, but the email could not be sent. Send the link again",
    data: { ...login, login_email: vendor.email, mail_sent: mailSent },
  });
});

/**
 * POST /accounts/:vendorId/send-link — staff sends a new set-password link and
 * removes a lock. The current password works until the vendor sets a new one.
 */
const sendAccountLink = handle("sendAccountLink", async (req, res) => {
  getPasswordPageUrl();
  const vendor = await getVendorForLogin(text(req.params.vendorId));
  if (!vendor.vendorLogin) throw new HttpError(404, "Vendor has no login");

  const { token, data } = createPasswordLink();
  await prisma.vendor_login.update({
    where: { id: vendor.vendorLogin.id },
    data: { ...data, failed_attempts: 0, locked_until: null },
  });
  if (!(await trySendLink(vendor, token))) {
    throw new HttpError(502, "The email could not be sent. Try again");
  }
  return res.status(200).json({
    success: true,
    message: `Set-password link sent to ${vendor.email}`,
  });
});

/**
 * GET /accounts — staff lists vendor logins, newest first.
 * Query: `search` (vendor name or email), `page`, `limit` (max 100).
 */
const getAccounts = handle("getAccounts", async (req, res) => {
  const toPositive = (value, fallback) => {
    const number = Number.parseInt(value, 10);
    return number > 0 && number < 1e6 ? number : fallback;
  };
  const page = toPositive(req.query.page, 1);
  const limit = Math.min(toPositive(req.query.limit, 20), MAX_LIMIT);
  const search = text(req.query.search);
  const where = search
    ? {
        vendor: {
          OR: [{ name: { contains: search } }, { email: { contains: search } }],
        },
      }
    : {};

  const [total, logins] = await Promise.all([
    prisma.vendor_login.count({ where }),
    prisma.vendor_login.findMany({
      where,
      orderBy: [{ created_at: "desc" }, { id: "desc" }],
      skip: (page - 1) * limit,
      take: limit,
      select: {
        id: true,
        password: true,
        locked_until: true,
        last_login_at: true,
        created_at: true,
        vendor: {
          select: { id: true, name: true, email: true, isActive: true },
        },
        created_by_user: { select: { id: true, name: true } },
      },
    }),
  ]);

  return res.status(200).json({
    success: true,
    message: "Vendor logins fetched successfully",
    data: logins.map(({ password, locked_until, vendor, ...login }) => ({
      ...login,
      vendor_id: vendor.id,
      vendor_name: vendor.name,
      login_email: vendor.email,
      is_active: vendor.isActive !== false,
      password_set: password !== null,
      is_locked: locked_until !== null && locked_until > new Date(),
    })),
    pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
  });
});

/* ------------------------------ vendor APIs ------------------------------ */

/**
 * POST /login — body: `email`, `password`. Five wrong passwords lock the login
 * for 15 minutes. Logging in ends the vendor's previous session.
 *
 * Responses: 200 · 400 · 401 wrong email or password · 403 deactivated ·
 *            429 locked
 */
const login = handle("login", async (req, res) => {
  const email = text(req.body?.email);
  const password = req.body?.password;
  if (!email || typeof password !== "string" || !password) {
    throw new HttpError(400, "Email and password are required");
  }

  const account = await findLoginByEmail(email);
  if (account?.locked_until > new Date()) {
    throw new HttpError(429, "Too many wrong attempts. Try again later");
  }

  const matches = await bcrypt.compare(
    password,
    account?.password ?? (await dummyHash),
  );
  if (!account?.password || !matches) {
    if (account?.password) {
      const { failed_attempts: failed } = await prisma.vendor_login.update({
        where: { id: account.id },
        data: { failed_attempts: { increment: 1 } },
        select: { failed_attempts: true },
      });
      if (failed >= MAX_FAILED_ATTEMPTS) {
        await prisma.vendor_login.update({
          where: { id: account.id },
          data: {
            failed_attempts: 0,
            locked_until: new Date(Date.now() + LOCK_MS),
          },
        });
      }
    }
    throw new HttpError(401, "Invalid email or password");
  }
  if (account.vendor.isActive === false) {
    throw new HttpError(403, "Your account is deactivated");
  }

  const tokens = createVendorTokens(account.id);
  await prisma.vendor_login.update({
    where: { id: account.id },
    data: {
      refresh_token: tokens.refreshTokenHash,
      failed_attempts: 0,
      locked_until: null,
      last_login_at: new Date(),
    },
  });

  const { id, name, email: loginEmail } = account.vendor;
  setTokenCookies(req, res, tokens);
  return res.status(200).json({
    success: true,
    message: "Login successful",
    data: {
      vendor: { id, name, email: loginEmail },
      access_token: tokens.accessToken,
      refresh_token: tokens.refreshToken,
    },
  });
});

/**
 * POST /refresh-token — body: `refresh_token`, or the cookie. Returns a new
 * pair; each refresh token works once.
 */
const refresh = handle("refresh", async (req, res) => {
  const refreshToken =
    text(req.body?.refresh_token) || text(req.cookies?.[REFRESH_COOKIE]);
  if (!refreshToken) throw new HttpError(401, "Refresh token is required");

  const expired = () => new HttpError(401, "Session ended, please log in again");
  const payload = verifyRefreshToken(refreshToken);
  if (!payload) throw expired();

  const account = await prisma.vendor_login.findUnique({
    where: { id: payload.login_id },
    select: { id: true, vendor: { select: { isActive: true } } },
  });
  if (!account) throw expired();
  if (account.vendor.isActive === false) {
    throw new HttpError(403, "Your account is deactivated");
  }

  // Replaces the stored token only while it is still the one that was sent.
  const tokens = createVendorTokens(account.id);
  const { count } = await prisma.vendor_login.updateMany({
    where: { id: account.id, refresh_token: hashToken(refreshToken) },
    data: { refresh_token: tokens.refreshTokenHash },
  });
  if (!count) throw expired();

  setTokenCookies(req, res, tokens);
  return res.status(200).json({
    success: true,
    message: "Token refreshed",
    data: {
      access_token: tokens.accessToken,
      refresh_token: tokens.refreshToken,
    },
  });
});

/** Issues and mails a reset link, unless one was sent in the last minutes. */
const issueResetLink = async (email) => {
  const account = await findLoginByEmail(email);
  if (!account || account.vendor.isActive === false) return;

  const sentAt = account.reset_token_expiry
    ? account.reset_token_expiry.getTime() - LINK_TTL_MS
    : 0;
  if (Date.now() - sentAt < LINK_RESEND_GAP_MS) return;

  const { token, data } = createPasswordLink();
  await prisma.vendor_login.update({ where: { id: account.id }, data });
  await sendPasswordLink(account.vendor, token);
};

/**
 * POST /forgot-password — body: `email`. The reply is always the same and does
 * not wait for the mail, so it never tells whether an email has a login.
 */
const forgotPassword = handle("forgotPassword", async (req, res) => {
  const email = text(req.body?.email);
  if (!email) throw new HttpError(400, "Email is required");
  getPasswordPageUrl();

  issueResetLink(email).catch((error) =>
    console.error("[vendorLogin.forgotPassword]", error),
  );
  return res.status(200).json({
    success: true,
    message: "If this email has a vendor login, a link has been sent to it",
  });
});

/**
 * POST /set-password — body: `token` from the emailed link, `password`. Used
 * for the first password and for a forgotten one. Ends any open session.
 */
const setPassword = handle("setPassword", async (req, res) => {
  const token = text(req.body?.token);
  if (!token) throw new HttpError(400, "token is required");
  assertNewPassword(req.body.password);

  const { count } = await prisma.vendor_login.updateMany({
    where: {
      reset_token: hashToken(token),
      reset_token_expiry: { gt: new Date() },
    },
    data: {
      password: await bcrypt.hash(req.body.password, SALT_ROUNDS),
      reset_token: null,
      reset_token_expiry: null,
      refresh_token: null,
      failed_attempts: 0,
      locked_until: null,
    },
  });
  if (!count) throw new HttpError(400, "This link is invalid or has expired");

  return res.status(200).json({
    success: true,
    message: "Password set successfully. Please log in",
  });
});

/**
 * POST /change-password — logged-in vendor; body: `current_password`,
 * `new_password`. The vendor has to log in again.
 */
const changePassword = handle("changePassword", async (req, res) => {
  const { current_password: current, new_password: next } = req.body ?? {};
  if (typeof current !== "string" || !current) {
    throw new HttpError(400, "current_password is required");
  }
  assertNewPassword(next);
  if (next === current) {
    throw new HttpError(400, "New password must be different");
  }

  const account = await prisma.vendor_login.findUnique({
    where: { id: req.vendor.loginId },
    select: { password: true },
  });
  if (!(await bcrypt.compare(current, account?.password ?? (await dummyHash)))) {
    throw new HttpError(400, "Current password is wrong");
  }

  await prisma.vendor_login.update({
    where: { id: req.vendor.loginId },
    data: {
      password: await bcrypt.hash(next, SALT_ROUNDS),
      reset_token: null,
      reset_token_expiry: null,
      refresh_token: null,
    },
  });
  clearTokenCookies(req, res);
  return res.status(200).json({
    success: true,
    message: "Password changed successfully. Please log in again",
  });
});

/** POST /logout — ends the logged-in vendor's session. */
const logout = handle("logout", async (req, res) => {
  await prisma.vendor_login.update({
    where: { id: req.vendor.loginId },
    data: { refresh_token: null },
  });
  clearTokenCookies(req, res);
  return res
    .status(200)
    .json({ success: true, message: "Logged out successfully" });
});

/** GET /me — the logged-in vendor's own profile. */
const getProfile = handle("getProfile", async (req, res) => {
  const vendor = await prisma.vendor.findUnique({
    where: { id: req.vendor.id },
    select: {
      id: true,
      name: true,
      email: true,
      contactPerson: true,
      contactNumber: true,
      alternateNumber: true,
      gstNumber: true,
      address: true,
      city: true,
      state: true,
      pincode: true,
      zipCode: true,
      country: true,
      currency: true,
      type: true,
    },
  });
  return res.status(200).json({
    success: true,
    message: "Profile fetched successfully",
    data: vendor,
  });
});

module.exports = {
  createAccount,
  sendAccountLink,
  getAccounts,
  login,
  refresh,
  forgotPassword,
  setPassword,
  changePassword,
  logout,
  getProfile,
};
