/**
 * GET /api/cron — تنظيف المهام المنتهية الصلاحية والصفوف اليتيمة (يُجدول في vercel.json).
 */
const handlers = require("../../lib/handlers");

module.exports = async (req, res) => handlers.cron(req, res);
