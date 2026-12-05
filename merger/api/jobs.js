/**
 * POST /api/jobs — إنشاء مهمة دمج (وضع الروابط videos أو وضع الرفع files).
 */
const handlers = require("../../lib/handlers");

module.exports = async (req, res) => handlers.createJob(req, res);
