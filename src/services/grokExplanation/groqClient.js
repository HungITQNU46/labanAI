'use strict';
const { ExplanationError, responseError } = require('./constants');
const { buildGroqRequest } = require('./explanationPrompt');

function readSettings(config) {
    const settings = config();
    if (settings?.provider !== 'groq' || typeof settings.apiKey !== 'string' ||
        !/^gsk_[A-Za-z0-9_-]+$/.test(settings.apiKey)) throw new ExplanationError('AI_NOT_CONFIGURED');
    const model = settings.model;
    if (typeof model !== 'string' || !model || model.length > 160 || !/^[A-Za-z0-9._:/-]+$/.test(model)) throw new ExplanationError('AI_NOT_CONFIGURED');
    return { provider: 'groq', apiKey: settings.apiKey, model };
}

async function limitedJson(response) {
    if (!response.body) throw responseError('EMPTY_RESPONSE_BODY');
    let size = 0; const chunks = [];
    for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > 32768) throw new ExplanationError('PROVIDER_RESPONSE_TOO_LARGE');
        chunks.push(Buffer.from(chunk));
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw responseError('RESPONSE_JSON_PARSE'); }
}

function retryDelayMs(value, now) {
    if (typeof value !== 'string' || !value.trim()) return 60000;
    const trimmed = value.trim();
    const delay = /^\d+(?:\.\d+)?$/.test(trimmed) ? Math.ceil(Number(trimmed) * 1000) : Date.parse(trimmed) - now;
    return Number.isSafeInteger(delay) && Number.isSafeInteger(now + delay) ? Math.max(0, delay) : 60000;
}

function completionDiagnostics(data) {
    const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
    const finish = data?.choices?.[0]?.finish_reason;
    return {
        finishReason: ['stop','length','tool_calls','content_filter'].includes(finish) ? finish : 'OTHER_OR_MISSING',
        completionTokens: count(data?.usage?.completion_tokens),
        reasoningTokens: count(data?.usage?.completion_tokens_details?.reasoning_tokens),
        reasoningPresent: typeof data?.choices?.[0]?.message?.reasoning === 'string'
    };
}

function diagnosticRequestId(response, data, apiKey) {
    const value = response.headers.get('x-request-id') || data?.x_groq?.id;
    return typeof value === 'string' && /^req_[a-z0-9]{16,64}$/i.test(value) && !value.includes(apiKey) ? value : 'UNAVAILABLE';
}

function rateLimitDiagnostics(headers, at) {
    const bounded = value => Number.isFinite(value) && value >= 0 && value <= 86400000 ? Math.ceil(value) : null;
    const remaining = name => {
        const value = headers.get(name);
        return typeof value === 'string' && /^\d{1,10}$/.test(value) && Number(value) <= 1000000000 ? Number(value) : null;
    };
    const duration = name => {
        const value = headers.get(name);
        if (typeof value !== 'string' || value.length > 64) return null;
        const parts = [...value.matchAll(/(\d{1,6}(?:\.\d{1,3})?)(ms|s|m|h)/g)];
        if (!parts.length || parts.map(p=>p[0]).join('') !== value) return null;
        let total=0,previous=Infinity;
        for (const part of parts) {
            const unit = {h:3600000,m:60000,s:1000,ms:1}[part[2]];
            if (unit >= previous) return null;
            previous=unit;total+=Number(part[1])*unit;
        }
        return bounded(total);
    };
    const retry = headers.get('retry-after');
    let retryAfterMs=null;
    if (typeof retry==='string' && retry.length<=64) {
        if (/^\d+(?:\.\d+)?$/.test(retry.trim())) retryAfterMs=bounded(Number(retry)*1000);
        else if (/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(retry)) retryAfterMs=bounded(Math.max(0,Date.parse(retry)-at));
    }
    return {retryAfterMs,remainingRequests:remaining('x-ratelimit-remaining-requests'),
        remainingTokens:remaining('x-ratelimit-remaining-tokens'),
        resetRequestsMs:duration('x-ratelimit-reset-requests'),resetTokensMs:duration('x-ratelimit-reset-tokens')};
}

function createGroqClient({ fetchImpl = (...args) => fetch(...args), timeoutMs = 15000, now = Date.now } = {}) {
    let blockedUntil = 0;
    function rateLimitError() {
        const error = new ExplanationError('PROVIDER_QUOTA_OR_RATE_LIMIT', 429);
        error.retryAfterSeconds = Math.max(0, Math.ceil((blockedUntil - now()) / 1000));
        return error;
    }
    async function request(context, settings) {
        if (now() < blockedUntil) throw rateLimitError();
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const response = await fetchImpl('https://api.groq.com/openai/v1/chat/completions', {
                method: 'POST', redirect: 'error', signal: controller.signal,
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${settings.apiKey}` },
                body: JSON.stringify(buildGroqRequest(context, settings.model))
            });
            if (response.status === 429) {
                const at = now();
                blockedUntil = at + retryDelayMs(response.headers.get('retry-after'), at);
                console.warn('[groqExplanation] provider rate limit', {
                    httpStatus:429,code:'PROVIDER_QUOTA_OR_RATE_LIMIT',
                    requestId:diagnosticRequestId(response,null,settings.apiKey),
                    ...rateLimitDiagnostics(response.headers,at)
                });
                throw rateLimitError(); // No automatic retries or key/provider rotation.
            }
            if (!response.ok) {
                // Only allowlisted classifications leave the provider error envelope.
                // Never log message, failed_generation, arbitrary param values or headers.
                let detail = {};
                try {
                    const data = await limitedJson(response);
                    const allowed = (value, values) => values.includes(value) ? value : 'OTHER_OR_MISSING';
                    detail = {
                        requestId: diagnosticRequestId(response, data, settings.apiKey),
                        type: allowed(data?.error?.type, ['invalid_request_error', 'authentication_error', 'rate_limit_error', 'server_error']),
                        code: allowed(data?.error?.code, ['json_validate_failed', 'tool_use_failed', 'model_not_found', 'invalid_api_key', 'invalid_request_error', 'unsupported_parameter']),
                        param: allowed(data?.error?.param, ['model', 'store', 'response_format', 'reasoning_format', 'include_reasoning', 'reasoning_effort', 'max_completion_tokens', 'stream', 'n', 'temperature', 'messages']),
                        ...completionDiagnostics(data)
                    };
                } catch { detail = { envelope: 'UNREADABLE' }; }
                console.warn('[groqExplanation] provider rejected request', { httpStatus: response.status, ...detail });
                const code = ({ 401: 'PROVIDER_AUTHENTICATION_FAILED', 403: 'PROVIDER_ACCESS_DENIED',
                    400: 'PROVIDER_MODEL_OR_REQUEST_INVALID', 404: 'PROVIDER_MODEL_OR_REQUEST_INVALID' })[response.status] || 'PROVIDER_UNAVAILABLE';
                throw new ExplanationError(code);
            }
            const data = await limitedJson(response);
            console.info('[groqExplanation] completion metadata', { httpStatus:response.status,
                requestId:diagnosticRequestId(response,data,settings.apiKey), ...completionDiagnostics(data) });
            if (data?.object !== 'chat.completion' || !Array.isArray(data.choices) || data.choices.length !== 1) throw responseError('CHAT_COMPLETION_ENVELOPE');
            const choice = data.choices[0], message = choice?.message;
            if (choice?.finish_reason !== 'stop') throw responseError('FINISH_REASON', 'PROVIDER_INCOMPLETE_RESPONSE');
            if (choice.index !== 0 || message?.role !== 'assistant' || message.refusal || message.tool_calls || message.function_call ||
                typeof message.content !== 'string' || message.content.length > 5000) throw responseError('ASSISTANT_MESSAGE');
            let output;
            try { output = JSON.parse(message.content); } catch { throw responseError('CONTENT_JSON_PARSE'); }
            if (JSON.stringify(output)?.includes(settings.apiKey)) throw new ExplanationError('PROVIDER_UNSAFE_RESPONSE');
            return output;
        } catch (error) {
            if (controller.signal.aborted) throw new ExplanationError('PROVIDER_TIMEOUT');
            if (error instanceof ExplanationError) throw error;
            throw new ExplanationError('PROVIDER_UNAVAILABLE');
        } finally { clearTimeout(timer); }
    }
    return { request };
}

module.exports = { createGroqClient, readSettings };
