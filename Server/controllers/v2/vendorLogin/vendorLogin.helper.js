const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const sendMail = require("../../../util/mail/sendMail");

const MINUTE = 60 * 1000;

const ACCESS_TTL_SECONDS = 60 * 60; // 1 hour
const REFRESH_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
const LINK_TTL_MS = 24 * 60 * MINUTE; // set-password link
const LINK_RESEND_GAP_MS = 5 * MINUTE; // between two forgot-password mails
const MAX_FAILED_ATTEMPTS = 5;
const LOCK_MS = 15 * MINUTE;

const ACCESS_COOKIE = "vendorAccessToken";
const REFRESH_COOKIE = "vendorRefreshToken";

/** Error shown to the client as is, with its HTTP status. */
class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

/** Trimmed string, or "" for anything that is not a string. */
const text = (value) => (typeof value === "string" ? value.trim() : "");

const isEmail = (value) =>
  typeof value === "string" && /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(value);

/** Tokens are stored only as this hash, so a database leak exposes none. */
const hashToken = (token) =>
  crypto.createHash("sha256").update(token).digest("hex");

/**
 * Vendor tokens are signed with keys derived from the staff ones, so a vendor
 * token never passes a staff check, nor the other way round.
 */
const vendorKey = (secret, purpose) =>
  crypto.createHmac("sha256", secret).update(`vendor-${purpose}`).digest();
const accessKey = () => vendorKey(process.env.ACCESS_TOKEN_KEY, "access");
const refreshKey = () => vendorKey(process.env.REFRESH_TOKEN_KEY, "refresh");

/** Ties an access token to the session whose refresh token hash is stored. */
const sessionId = (refreshTokenHash) => refreshTokenHash.slice(0, 32);

/**
 * New access + refresh token pair for a vendor_login record. Store
 * `refreshTokenHash` on the record; that makes this the only valid session.
 */
const createVendorTokens = (loginId) => {
  const refreshToken = jwt.sign(
    { login_id: loginId, jti: crypto.randomUUID() },
    refreshKey(),
    { expiresIn: REFRESH_TTL_SECONDS },
  );
  const refreshTokenHash = hashToken(refreshToken);
  const accessToken = jwt.sign(
    { login_id: loginId, sid: sessionId(refreshTokenHash) },
    accessKey(),
    { expiresIn: ACCESS_TTL_SECONDS },
  );
  return { accessToken, refreshToken, refreshTokenHash };
};

const verifyWith = (getKey) => (token) => {
  const key = getKey();
  try {
    return jwt.verify(token, key, { algorithms: ["HS256"] });
  } catch {
    return null;
  }
};
/** Payload of a valid token, or null when it is invalid or expired. */
const verifyAccessToken = verifyWith(accessKey);
const verifyRefreshToken = verifyWith(refreshKey);

/** New one-time set-password link: the raw token and the columns to store. */
const createPasswordLink = () => {
  const token = crypto.randomBytes(32).toString("hex");
  return {
    token,
    data: {
      reset_token: hashToken(token),
      reset_token_expiry: new Date(Date.now() + LINK_TTL_MS),
    },
  };
};

/** Frontend page that reads `?token=` and calls the set-password API. */
const getPasswordPageUrl = () => {
  const url = text(process.env.VENDOR_PASSWORD_PAGE_URL);
  if (!url) {
    throw new HttpError(
      500,
      "VENDOR_PASSWORD_PAGE_URL is not set on the server",
    );
  }
  return url;
};

const sendPasswordLink = async (vendor, token) => {
  const url = new URL(getPasswordPageUrl());
  url.searchParams.set("token", token);
  await sendMail({
    to: vendor.email,
    subject: "Set your vendor account password",
    text: `Dear ${vendor.name},

Use this link to set the password of your vendor account:
${url}

Your login ID is ${vendor.email}.
The link works once and expires in 24 hours. If you did not expect this email, you can ignore it.`,
  });
};

const cookieOptions = (req) => ({
  httpOnly: true,
  secure: req.secure,
  sameSite: "Lax",
});

const setTokenCookies = (req, res, { accessToken, refreshToken }) =>
  res
    .cookie(ACCESS_COOKIE, accessToken, {
      ...cookieOptions(req),
      maxAge: ACCESS_TTL_SECONDS * 1000,
    })
    .cookie(REFRESH_COOKIE, refreshToken, {
      ...cookieOptions(req),
      maxAge: REFRESH_TTL_SECONDS * 1000,
    });

const clearTokenCookies = (req, res) =>
  res
    .clearCookie(ACCESS_COOKIE, cookieOptions(req))
    .clearCookie(REFRESH_COOKIE, cookieOptions(req));

module.exports = {
  ACCESS_COOKIE,
  REFRESH_COOKIE,
  LINK_TTL_MS,
  LINK_RESEND_GAP_MS,
  MAX_FAILED_ATTEMPTS,
  LOCK_MS,
  HttpError,
  text,
  isEmail,
  hashToken,
  sessionId,
  createVendorTokens,
  verifyAccessToken,
  verifyRefreshToken,
  createPasswordLink,
  getPasswordPageUrl,
  sendPasswordLink,
  setTokenCookies,
  clearTokenCookies,
};
