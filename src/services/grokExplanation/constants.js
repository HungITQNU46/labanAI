'use strict';
const reference = require('../../../research/riasec27_top3_b1_v0/reference.json');
const READY = new Map(reference.majors.filter(m => m.status === 'READY_FOR_PROTOTYPE').map(m => [m.major_id, m]));
const RESEARCH_STATUS = 'RESEARCH_ONLY — TOP3_NOT_VALIDATED';
const RESEARCH_LIMITATIONS = 'Kết quả định hướng nghiên cứu, chưa được kiểm chứng và không thay thế tư vấn hướng nghiệp. Pearson r không phải phần trăm phù hợp; kết quả không dự đoán trúng tuyển.';
const UNAVAILABLE = 'Chưa thể tạo lời giải thích bằng AI lúc này';
const DOMAINS = ['R', 'I', 'A', 'S', 'E', 'C'];
class ExplanationError extends Error {
    constructor(code, status = 503) { super(UNAVAILABLE); this.code = code; this.status = status; }
}
// Internal diagnostics contain only fixed reason codes, never provider text or context.
function responseError(reason, code = 'PROVIDER_INVALID_RESPONSE') {
    const error = new ExplanationError(code);
    error.validationReason = reason;
    console.warn('[groqExplanation] response rejected', { code, reason });
    return error;
}
module.exports = { reference, READY, RESEARCH_STATUS, RESEARCH_LIMITATIONS, UNAVAILABLE, DOMAINS, ExplanationError, responseError };
