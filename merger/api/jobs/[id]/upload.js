/**
 * POST /api/jobs/{id}/upload?file=0&chunk=0 — استلام قطعة ثنائية خام (وضع الرفع فقط).
 */
const handlers = require("../../../lib/handlers");

module.exports = async (req, res) => handlers.uploadChunk(req, res);
