/**
 * POST /api/jobs/{id}/process — تنفيذ الدمج بشكل متزامن حاجب حتى اكتمال الخطوة.
 */
const handlers = require("../../../lib/handlers");

module.exports = async (req, res) => handlers.processJob(req, res);
