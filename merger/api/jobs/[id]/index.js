/**
 * GET/DELETE /api/jobs/{id} — حالة المهمة والتقدم، أو حذفها بكل قطعها.
 */
const handlers = require("../../../lib/handlers");

module.exports = async (req, res) =>
  req.method === "DELETE" ? handlers.deleteJob(req, res) : handlers.getJob(req, res);
