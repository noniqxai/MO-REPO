/**
 * GET/HEAD /api/jobs/{id}/video?download=1 — بث الناتج MP4 من تخزين BLOB مع دعم Range.
 */
const handlers = require("../../../lib/handlers");

module.exports = async (req, res) => handlers.streamVideo(req, res);
