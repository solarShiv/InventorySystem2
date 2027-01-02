const prisma = require("../../../config/prismaClient");
const {
  ACCESS_COOKIE,
  sessionId,
  text,
  verifyAccessToken,
} = require("./vendorLogin.helper");

/**
 * Allows only a logged-in, active vendor. Takes the token from the
 * `Authorization: Bearer` header or the vendorAccessToken cookie and sets
 * `req.vendor = { id, name, email, loginId }`. Always filter by
 * `req.vendor.id` in vendor APIs, never by an id the client sends.
 */
const vendorTokenVerification = async (req, res, next) => {
  const deny = (status, message) =>
    res.status(status).json({ success: false, message });

  try {
    const [scheme, bearer] = text(req.headers.authorization).split(" ");
    const token =
      scheme === "Bearer" && bearer ? bearer : req.cookies?.[ACCESS_COOKIE];
    if (!token) return deny(401, "No token provided");

    const payload = verifyAccessToken(token);
    if (!payload) return deny(401, "Invalid or expired token");

    const login = await prisma.vendor_login.findUnique({
      where: { id: payload.login_id },
      select: {
        id: true,
        refresh_token: true,
        vendor: {
          select: { id: true, name: true, email: true, isActive: true },
        },
      },
    });
    // Logout, a new login or a password change ends the older session.
    if (
      !login?.refresh_token ||
      sessionId(login.refresh_token) !== payload.sid
    ) {
      return deny(401, "Session ended, please log in again");
    }
    if (login.vendor.isActive === false) {
      return deny(403, "Your account is deactivated");
    }

    const { id, name, email } = login.vendor;
    req.vendor = { id, name, email, loginId: login.id };
    return next();
  } catch (error) {
    console.error("[vendorTokenVerification]", error);
    return deny(500, "Internal Server Error");
  }
};

module.exports = { vendorTokenVerification };
