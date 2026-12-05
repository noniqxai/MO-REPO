/**
 * GET /api/config — بطاقة تعريف الخدمة وحدودها وإعدادات ffmpeg.
 */
const handlers = require("../../lib/handlers");

module.exports = async (req, res) => handlers.config(req, res);
