import * as vscode from 'vscode';
import * as http from 'http';
import { randomUUID } from 'crypto';
import { WebSocketServer, WebSocket, type RawData } from 'ws';

let server: http.Server | null = null;
let responseWebSocketServer: WebSocketServer | null = null;
let statusBarItem: vscode.StatusBarItem;
let standbyTimer: ReturnType<typeof setInterval> | null = null;

const responseState = new Map<string, ResponseState>();
const activeResponseCancellations = new Map<string, () => void>();
const RESPONSE_STATE_TTL_MS = 30 * 60 * 1000;
const RESPONSE_STATE_MAX = 128;
const REQUEST_BODY_MAX_BYTES = 32 * 1024 * 1024;
const REQUEST_BODY_TIMEOUT_MS = 30_000;
const SERVER_HEADERS_TIMEOUT_MS = 15_000;
const SERVER_REQUEST_TIMEOUT_MS = 120_000;
const SERVER_KEEP_ALIVE_TIMEOUT_MS = 5_000;

class RequestBodyError extends Error {
    constructor(readonly statusCode: 400 | 408 | 413, message: string) {
        super(message);
        this.name = 'RequestBodyError';
    }
}

function getPort(): number {
    const config = vscode.workspace.getConfiguration('copilot-lm-proxy');
    return config.get<number>('port', 19823);
}

type ProxyState = 'running' | 'standby' | 'stopped' | 'error';
let currentState: ProxyState = 'stopped';

export function activate(context: vscode.ExtensionContext) {
    console.log('Copilot LM Proxy extension activated');

    statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    statusBarItem.command = 'copilot-lm-proxy.showSurface';
    context.subscriptions.push(statusBarItem);
    updateStatusBar('stopped');

    startServer();

    context.subscriptions.push(
        vscode.commands.registerCommand('copilot-lm-proxy.start', () => startServer()),
        vscode.commands.registerCommand('copilot-lm-proxy.stop', stopServer),
        vscode.commands.registerCommand('copilot-lm-proxy.showSurface', showSurface)
    );
}

function showSurface() {
    const port = getPort();
    void vscode.window.showInformationMessage([
        `Copilot LM Proxy (${port})`,
        'HTTP: /health | /v1/models | /v1/chat/completions (stream/tools)',
        'Responses: /responses | /v1/responses (HTTP/SSE)',
        'WebSocket: /responses | /v1/responses',
        'Images: image_url/input_image via data/http(s) (10 MiB/part)',
        'State: previous_response_id (memory, 30m) | Debug: /v1/debug',
        'Python: sync/async chat, streaming, models, health',
        'Docs: README.md > Responses API / multimodal input'
    ].join('\n'));
}

async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    const path = responsePath(req.url);

    if (req.method === 'OPTIONS') {
        res.writeHead(200);
        res.end();
        return;
    }

    const declaredBodyBytes = Number(req.headers['content-length'] ?? 0);
    if (req.method === 'POST' && Number.isFinite(declaredBodyBytes)
        && declaredBodyBytes > REQUEST_BODY_MAX_BYTES) {
        writeRequestBodyError(
            res,
            new RequestBodyError(413, `request body exceeds ${REQUEST_BODY_MAX_BYTES} bytes`)
        );
        return;
    }

    if (path === '/health' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', pid: process.pid }));
        return;
    }

    if (path === '/v1/models' && (req.method === 'GET' || req.method === 'POST')) {
        await handleListModels(res);
        return;
    }

    const responsesRoute = parseResponsesRoute(path);
    if (responsesRoute?.id) {
        await handleStoredResponse(req, res, responsesRoute);
        return;
    }

    if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Method not allowed' }));
        return;
    }

    if (path === '/v1/chat/completions') {
        await handleChatCompletion(req, res);
    } else if (path === '/v1/debug') {
        await handleDebug(req, res);
    } else if (isResponsesPath(path)) {
        await handleResponses(req, res);
    } else {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
    }
}

async function handleDebug(req: http.IncomingMessage, res: http.ServerResponse) {
    try {
        const body = await readRequestBody(req);
        const { model } = body ? JSON.parse(body) : {};
            const selector: vscode.LanguageModelChatSelector = model ? { id: model } : {};
            const models = await vscode.lm.selectChatModels(selector);

            if (models.length === 0) {
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'No models found. Is Copilot signed in?' }));
                return;
            }

            const msg = vscode.LanguageModelChatMessage.User('Say "test" and nothing else.');
            console.log('Copilot LM Proxy Debug: Attempting sendRequest with model:', models[0]?.id);

            const response = await models[0].sendRequest([msg], {});
            console.log('Copilot LM Proxy Debug: sendRequest returned:', typeof response);
            console.log('Copilot LM Proxy Debug: response keys:', Object.keys(response));

            let text = '';
            let chunks = 0;
            for await (const part of response.stream) {
                if (part instanceof vscode.LanguageModelTextPart) {
                    chunks++;
                    text += part.value;
                    console.log(`Copilot LM Proxy Debug: chunk ${chunks}: "${part.value}"`);
                } else {
                    console.log(`Copilot LM Proxy Debug: non-text part:`, typeof part, JSON.stringify(part));
                }
            }

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ model: models[0].id, chunks, text, responseKeys: Object.keys(response) }));
    } catch (error: any) {
        console.error('Copilot LM Proxy Debug error:', error);
        if (error instanceof RequestBodyError) {
            writeRequestBodyError(res, error);
            return;
        }
        if (!res.destroyed && !res.writableEnded) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: String(error), code: error?.code, cause: String(error?.cause) }));
        }
    }
}

async function handleListModels(res: http.ServerResponse) {
    try {
        const models = await vscode.lm.selectChatModels({});
        const modelList = models.map(m => ({
            id: m.id,
            object: 'model',
            family: m.family,
            vendor: m.vendor,
            version: m.version,
            maxInputTokens: m.maxInputTokens,
            supported_endpoints: ['/chat/completions', '/responses', 'ws:/responses']
        }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        // Return both OpenAI format (data) and legacy format (models)
        res.end(JSON.stringify({ object: 'list', data: modelList, models: modelList }));
    } catch (error) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: String(error) }));
    }
}

type OpenAIMessage = {
    role: string;
    content?: unknown;
    tool_call_id?: string;
    tool_calls?: Array<{
        id?: string;
        type?: string;
        function?: { name?: string; arguments?: string };
        custom?: { name?: string; input?: unknown };
    }>;
};

type OpenAITool = {
    type?: string;
    function?: { name?: string; description?: string; parameters?: object };
};

type ResponsesRecord = Record<string, unknown>;
type ResponseState = {
    messages: OpenAIMessage[];
    response: ResponsesRecord;
    expiresAt: number;
};
type ResponseEventSink = (event: ResponsesRecord) => void | Promise<void>;
type ResponsesRoute = { id?: string; action?: 'cancel' | 'input_items' };

function asRecord(value: unknown): ResponsesRecord | null {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value as ResponsesRecord
        : null;
}

function responseId(prefix: string): string {
    return `${prefix}_${randomUUID().replaceAll('-', '')}`;
}

function responseOutputText(value: unknown): string {
    if (typeof value === 'string') {
        return value;
    }
    if (Array.isArray(value)) {
        return messageText(value);
    }
    if (value === undefined || value === null) {
        return '';
    }
    return JSON.stringify(value);
}

function responsesInputMessages(input: unknown): OpenAIMessage[] {
    if (typeof input === 'string') {
        return [{ role: 'user', content: input }];
    }
    if (!Array.isArray(input)) {
        throw new Error('"input" is required and must be a string or an array');
    }

    const messages: OpenAIMessage[] = [];
    for (const rawItem of input) {
        const item = asRecord(rawItem);
        if (!item) {
            throw new Error('every Responses input item must be an object');
        }
        const type = typeof item.type === 'string' ? item.type : '';
        if (type === 'message' || typeof item.role === 'string') {
            const role = String(item.role ?? '').trim();
            if (!['system', 'developer', 'user', 'assistant'].includes(role)) {
                throw new Error(`unsupported Responses message role: ${role}`);
            }
            messages.push({ role, content: item.content ?? '' });
        } else if (type === 'function_call') {
            const callId = String(item.call_id ?? item.id ?? '').trim();
            const name = String(item.name ?? '').trim();
            if (!callId || !name) {
                throw new Error('Responses function_call needs call_id and name');
            }
            const argumentsText = typeof item.arguments === 'string'
                ? item.arguments
                : JSON.stringify(item.arguments ?? {});
            messages.push({
                role: 'assistant',
                content: null,
                tool_calls: [{
                    id: callId,
                    type: 'function',
                    function: { name, arguments: argumentsText }
                }]
            });
        } else if (type === 'function_call_output') {
            const callId = String(item.call_id ?? '').trim();
            if (!callId) {
                throw new Error('Responses function_call_output needs call_id');
            }
            messages.push({
                role: 'tool',
                tool_call_id: callId,
                content: responseOutputText(item.output)
            });
        } else if (type === 'input_text') {
            messages.push({ role: 'user', content: String(item.text ?? '') });
        } else if (type === 'output_text') {
            messages.push({ role: 'assistant', content: String(item.text ?? '') });
        } else if (type === 'reasoning') {
            continue;
        } else {
            throw new Error(`unsupported Responses input item type: ${type || 'unknown'}`);
        }
    }
    return messages;
}

function responsesTools(rawTools: unknown): unknown {
    if (rawTools === undefined) {
        return undefined;
    }
    if (!Array.isArray(rawTools)) {
        throw new Error('"tools" must be an array');
    }
    return rawTools.map(rawTool => {
        const tool = asRecord(rawTool);
        if (!tool || tool.type !== 'function') {
            throw new Error('Responses tools must be function tools');
        }
        const name = String(tool.name ?? '').trim();
        if (!name) {
            throw new Error('Responses function tools need a name');
        }
        return {
            type: 'function',
            function: {
                name,
                description: String(tool.description ?? ''),
                parameters: tool.parameters
            }
        };
    });
}

function responsesToolChoice(rawChoice: unknown): unknown {
    if (!rawChoice || typeof rawChoice !== 'object' || Array.isArray(rawChoice)) {
        return rawChoice;
    }
    const choice = rawChoice as ResponsesRecord;
    if (choice.type !== 'function') {
        throw new Error('Responses tool_choice must identify a function');
    }
    const name = String(choice.name ?? '').trim();
    if (!name) {
        throw new Error('Responses function tool_choice needs a name');
    }
    return { type: 'function', function: { name } };
}

function pruneResponseState() {
    const now = Date.now();
    for (const [id, state] of responseState) {
        if (state.expiresAt <= now) {
            responseState.delete(id);
        }
    }
    while (responseState.size > RESPONSE_STATE_MAX) {
        const oldest = responseState.keys().next().value;
        if (oldest === undefined) {
            break;
        }
        responseState.delete(oldest);
    }
}

function getResponseState(id: string): ResponseState | undefined {
    pruneResponseState();
    return responseState.get(id);
}

function responseMessageOutput(id: string, text: string, status: string): ResponsesRecord {
    return {
        id,
        type: 'message',
        status,
        role: 'assistant',
        content: [{ type: 'output_text', text, annotations: [] }]
    };
}

function responseObject(
    parsed: ResponsesRecord,
    id: string,
    model: string,
    previousResponseId: string | null,
    output: ResponsesRecord[],
    status: string,
    createdAt: number
): ResponsesRecord {
    return {
        id,
        object: 'response',
        created_at: createdAt,
        completed_at: status === 'completed' ? createdAt : null,
        failed_at: null,
        cancelled_at: null,
        status,
        incomplete_details: null,
        model,
        previous_response_id: previousResponseId,
        instructions: typeof parsed.instructions === 'string' ? parsed.instructions : null,
        output,
        error: null,
        tools: Array.isArray(parsed.tools) ? parsed.tools : [],
        tool_choice: parsed.tool_choice ?? 'auto',
        truncation: parsed.truncation ?? 'disabled',
        parallel_tool_calls: parsed.parallel_tool_calls !== false,
        text: parsed.text ?? { format: { type: 'text' } },
        top_p: typeof parsed.top_p === 'number' ? parsed.top_p : 1,
        temperature: typeof parsed.temperature === 'number' ? parsed.temperature : 1,
        presence_penalty: typeof parsed.presence_penalty === 'number'
            ? parsed.presence_penalty
            : 0,
        frequency_penalty: typeof parsed.frequency_penalty === 'number'
            ? parsed.frequency_penalty
            : 0,
        max_output_tokens: typeof parsed.max_output_tokens === 'number'
            ? parsed.max_output_tokens
            : null,
        reasoning: parsed.reasoning ?? null,
        store: parsed.store !== false,
        metadata: asRecord(parsed.metadata),
        usage: null,
        user: typeof parsed.user === 'string' ? parsed.user : null
    };
}

function messageText(content: unknown): string {
    if (typeof content === 'string') {
        return content;
    }
    if (!Array.isArray(content)) {
        return '';
    }
    return content.map(part => {
        if (typeof part === 'string') {
            return part;
        }
        if (part && typeof part === 'object' && 'text' in part) {
            return String((part as { text?: unknown }).text ?? '');
        }
        return '';
    }).join('');
}

function toolInput(argumentsText: string | undefined): object {
    if (!argumentsText) {
        return {};
    }
    try {
        const parsed = JSON.parse(argumentsText);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('tool arguments must decode to an object');
        }
        return parsed;
    } catch (error) {
        throw new Error(`invalid tool arguments: ${String(error)}`);
    }
}

const MODEL_OPTION_FIELDS = [
    'temperature',
    'top_p',
    'max_tokens',
    'max_output_tokens',
    'reasoning_effort',
    'response_format',
    'stop',
    'seed',
    'frequency_penalty',
    'presence_penalty',
    'logprobs',
    'top_logprobs'
] as const;

function toVSCodeModelOptions(parsed: ResponsesRecord): Record<string, unknown> | undefined {
    const explicit = asRecord(parsed.model_options ?? parsed.modelOptions) ?? {};
    const options: Record<string, unknown> = { ...explicit };
    for (const field of MODEL_OPTION_FIELDS) {
        if (parsed[field] !== undefined) {
            options[field] = parsed[field];
        }
    }
    if (options.max_output_tokens === undefined && options.max_tokens !== undefined) {
        options.max_output_tokens = options.max_tokens;
    }
    return Object.keys(options).length ? options : undefined;
}

function toVSCodeRequestOptions(
    parsed: ResponsesRecord,
    rawTools: unknown,
    rawChoice: unknown
): vscode.LanguageModelChatRequestOptions {
    const toolOptions = toVSCodeToolRequest(rawTools, rawChoice);
    const modelOptions = toVSCodeModelOptions(parsed);
    return modelOptions ? { ...toolOptions, modelOptions } : toolOptions;
}

const MAX_DATA_PART_BYTES = 10 * 1024 * 1024;

function dataUrlPart(url: string): vscode.LanguageModelDataPart {
    const match = /^data:([^;,]+)?((?:;[^,]+)?),(.*)$/s.exec(url);
    if (!match) {
        throw new Error('data content must use a valid data URL');
    }
    const mimeType = match[1] || 'application/octet-stream';
    const metadata = match[2] || '';
    const payload = match[3];
    const bytes = metadata.includes(';base64')
        ? Buffer.from(payload, 'base64')
        : Buffer.from(decodeURIComponent(payload), 'utf8');
    if (bytes.length > MAX_DATA_PART_BYTES) {
        throw new Error('data content exceeds the 10 MiB limit');
    }
    return new vscode.LanguageModelDataPart(new Uint8Array(bytes), mimeType);
}

function base64DataPart(value: string, mimeType: string): vscode.LanguageModelDataPart {
    const bytes = Buffer.from(value, 'base64');
    if (bytes.length > MAX_DATA_PART_BYTES) {
        throw new Error('inline content exceeds the 10 MiB limit');
    }
    return new vscode.LanguageModelDataPart(new Uint8Array(bytes), mimeType);
}

async function remoteDataPart(url: string): Promise<vscode.LanguageModelDataPart> {
    if (url.startsWith('data:')) {
        return dataUrlPart(url);
    }
    if (!/^https?:\/\//i.test(url)) {
        throw new Error('multimodal URLs must be data:, http:, or https: URLs');
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
        const response = await fetch(url, { signal: controller.signal });
        if (!response.ok) {
            throw new Error(`multimodal fetch failed with HTTP ${response.status}`);
        }
        const contentLength = Number(response.headers.get('content-length') ?? 0);
        if (contentLength > MAX_DATA_PART_BYTES) {
            throw new Error('multimodal content exceeds the 10 MiB limit');
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.length > MAX_DATA_PART_BYTES) {
            throw new Error('multimodal content exceeds the 10 MiB limit');
        }
        return new vscode.LanguageModelDataPart(
            bytes,
            response.headers.get('content-type') || 'application/octet-stream'
        );
    } finally {
        clearTimeout(timeout);
    }
}

function contentPartUrl(part: ResponsesRecord): string | undefined {
    const image = asRecord(part.image_url);
    const source = asRecord(part.source);
    const value = image?.url ?? part.image_url ?? part.url ?? part.file_data ?? part.data
        ?? source?.data;
    return typeof value === 'string' ? value : undefined;
}

async function toVSCodeContentParts(
    content: unknown
): Promise<Array<vscode.LanguageModelTextPart | vscode.LanguageModelDataPart>> {
    if (typeof content === 'string') {
        return content ? [new vscode.LanguageModelTextPart(content)] : [];
    }
    if (!Array.isArray(content)) {
        return [];
    }
    const parts: Array<vscode.LanguageModelTextPart | vscode.LanguageModelDataPart> = [];
    for (const rawPart of content) {
        if (typeof rawPart === 'string') {
            parts.push(new vscode.LanguageModelTextPart(rawPart));
            continue;
        }
        const part = asRecord(rawPart);
        if (!part) {
            continue;
        }
        const type = String(part.type ?? '');
        if (type === 'text' || type === 'input_text' || type === 'output_text') {
            parts.push(new vscode.LanguageModelTextPart(String(part.text ?? '')));
            continue;
        }
        if (
            type === 'image_url'
            || type === 'input_image'
            || type === 'input_file'
            || type === 'file'
            || type === 'audio'
            || type === 'input_audio'
        ) {
            const inlineValue = part.file_data ?? (
                type === 'audio' || type === 'input_audio' ? part.data : undefined
            );
            if (
                typeof inlineValue === 'string'
                && !inlineValue.startsWith('data:')
                && !/^https?:\/\//i.test(inlineValue)
            ) {
                const format = typeof part.format === 'string' ? part.format : undefined;
                const mimeType = String(
                    part.mime_type ?? (format ? `audio/${format}` : 'application/octet-stream')
                );
                parts.push(base64DataPart(inlineValue, mimeType));
                continue;
            }
            const url = contentPartUrl(part);
            if (!url) {
                throw new Error(`${type} content needs a URL or inline data`);
            }
            parts.push(await remoteDataPart(url));
            continue;
        }
        throw new Error(`unsupported content part type: ${type || 'unknown'}`);
    }
    return parts;
}

async function toVSCodeMessage(
    message: OpenAIMessage,
    customCalls: Map<string, string>
): Promise<vscode.LanguageModelChatMessage> {
    const contentParts = await toVSCodeContentParts(message.content);
    const text = messageText(message.content);
    if (message.role === 'assistant') {
        const parts: Array<
            vscode.LanguageModelTextPart
            | vscode.LanguageModelDataPart
            | vscode.LanguageModelToolCallPart
        > = [...contentParts];
        for (const call of message.tool_calls ?? []) {
            const callId = String(call.id ?? '').trim();
            if (!callId) {
                throw new Error('assistant tool call id is required');
            }
            if (call.type === 'custom' || call.custom !== undefined) {
                const name = String(call.custom?.name ?? '').trim();
                if (!name || typeof call.custom?.input !== 'string') {
                    throw new Error('custom tool call must have a name and string input');
                }
                customCalls.set(callId, name);
                parts.push(new vscode.LanguageModelTextPart(
                    `[Custom tool call: ${name}]\n${call.custom.input}`
                ));
                continue;
            }
            const name = String(call.function?.name ?? '').trim();
            if (!name || (call.type !== undefined && call.type !== 'function')) {
                throw new Error('assistant tool call must be a named function or custom tool');
            }
            parts.push(new vscode.LanguageModelToolCallPart(
                callId,
                name,
                toolInput(call.function?.arguments)
            ));
        }
        return vscode.LanguageModelChatMessage.Assistant(parts.length ? parts : text);
    }
    if (message.role === 'tool') {
        const callId = String(message.tool_call_id ?? '').trim();
        if (callId) {
            const customName = customCalls.get(callId);
            if (customName) {
                return vscode.LanguageModelChatMessage.User(
                    `[Custom tool result: ${customName}]\n${text}`
                );
            }
            return vscode.LanguageModelChatMessage.User([
                new vscode.LanguageModelToolResultPart(
                    callId,
                    contentParts.length ? contentParts : [new vscode.LanguageModelTextPart(text)]
                )
            ]);
        }
    }
    if (message.role === 'system' || message.role === 'developer') {
        const systemParts = [...contentParts];
        const firstTextIndex = systemParts.findIndex(
            part => part instanceof vscode.LanguageModelTextPart
        );
        if (firstTextIndex >= 0) {
            systemParts[firstTextIndex] = new vscode.LanguageModelTextPart(`[System] ${text}`);
        } else {
            systemParts.unshift(new vscode.LanguageModelTextPart(`[System] ${text}`));
        }
        return vscode.LanguageModelChatMessage.User(systemParts);
    }
    return vscode.LanguageModelChatMessage.User(
        contentParts.length ? contentParts : text
    );
}

async function toVSCodeMessages(
    messages: OpenAIMessage[],
    customCalls: Map<string, string>
): Promise<vscode.LanguageModelChatMessage[]> {
    const converted: vscode.LanguageModelChatMessage[] = [];
    for (const message of messages) {
        converted.push(await toVSCodeMessage(message, customCalls));
    }
    return converted;
}

function dataUrlFromPart(part: vscode.LanguageModelDataPart): string {
    return `data:${part.mimeType};base64,${Buffer.from(part.data).toString('base64')}`;
}

function openAIDataPart(part: vscode.LanguageModelDataPart): ResponsesRecord {
    const url = dataUrlFromPart(part);
    if (part.mimeType.startsWith('image/')) {
        return { type: 'image_url', image_url: { url } };
    }
    return { type: 'input_file', file_data: url, mime_type: part.mimeType };
}

function responseDataPart(part: vscode.LanguageModelDataPart): ResponsesRecord {
    return {
        type: 'output_data',
        mime_type: part.mimeType,
        data: Buffer.from(part.data).toString('base64')
    };
}

function isLanguageModelDataPart(part: unknown): part is vscode.LanguageModelDataPart {
    return typeof vscode.LanguageModelDataPart === 'function'
        && part instanceof vscode.LanguageModelDataPart;
}

function responseDataMessageOutput(
    id: string,
    part: vscode.LanguageModelDataPart,
    status: string
): ResponsesRecord {
    return {
        id,
        type: 'message',
        status,
        role: 'assistant',
        content: [responseDataPart(part)]
    };
}

function responseInputItems(messages: OpenAIMessage[]): ResponsesRecord[] {
    const items: ResponsesRecord[] = [];
    for (const message of messages) {
        if (message.role === 'tool' && message.tool_call_id) {
            items.push({
                type: 'function_call_output',
                call_id: message.tool_call_id,
                output: responseOutputText(message.content)
            });
            continue;
        }
        for (const call of message.tool_calls ?? []) {
            items.push({
                type: 'function_call',
                id: call.id,
                call_id: call.id,
                name: call.function?.name,
                arguments: call.function?.arguments ?? '{}'
            });
        }
        if (message.content !== undefined && message.content !== null) {
            items.push({
                type: 'message',
                role: message.role,
                content: message.content
            });
        }
    }
    return items;
}

async function handleStoredResponse(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    route: ResponsesRoute
) {
    const id = route.id as string;
    const state = getResponseState(id);
    if (route.action === 'cancel' && req.method === 'POST') {
        const cancel = activeResponseCancellations.get(id);
        if (cancel) {
            cancel();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ id, object: 'response', status: 'cancelling' }));
            return;
        }
    }
    if (!state) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `response ${id} was not found in proxy memory` }));
        return;
    }
    if (route.action === 'input_items' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            object: 'list',
            data: responseInputItems(state.messages)
        }));
        return;
    }
    if (!route.action && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(state.response));
        return;
    }
    if (!route.action && req.method === 'DELETE') {
        responseState.delete(id);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id, object: 'response', deleted: true }));
        return;
    }
    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Method not allowed' }));
}

function toVSCodeTools(rawTools: unknown): vscode.LanguageModelChatTool[] {
    if (rawTools === undefined) {
        return [];
    }
    if (!Array.isArray(rawTools)) {
        throw new Error('tools must be an array');
    }
    const tools: vscode.LanguageModelChatTool[] = [];
    for (const raw of rawTools as OpenAITool[]) {
        const name = String(raw?.function?.name ?? '').trim();
        if (raw?.type !== 'function' || !name) {
            throw new Error('every tool must be a named function');
        }
        const parameters = raw.function?.parameters;
        if (
            parameters !== undefined
            && (!parameters || typeof parameters !== 'object' || Array.isArray(parameters))
        ) {
            throw new Error(`tool ${name} parameters must be a JSON schema object`);
        }
        tools.push({
            name,
            description: String(raw.function?.description ?? ''),
            inputSchema: parameters
        });
    }
    return tools;
}

function toVSCodeToolRequest(
    rawTools: unknown,
    rawChoice: unknown
): Pick<vscode.LanguageModelChatRequestOptions, 'tools' | 'toolMode'> {
    const tools = toVSCodeTools(rawTools);
    if (rawChoice === 'none') {
        return { tools: [] };
    }
    if (rawChoice === undefined || rawChoice === 'auto') {
        return {
            tools,
            ...(tools.length ? { toolMode: vscode.LanguageModelChatToolMode.Auto } : {})
        };
    }
    if (rawChoice === 'required') {
        if (!tools.length) {
            throw new Error('required tool choice needs at least one tool');
        }
        return { tools, toolMode: vscode.LanguageModelChatToolMode.Required };
    }
    if (rawChoice && typeof rawChoice === 'object' && !Array.isArray(rawChoice)) {
        const choice = rawChoice as { type?: unknown; function?: { name?: unknown } };
        const name = typeof choice.function?.name === 'string'
            ? choice.function.name.trim()
            : '';
        if (choice.type !== 'function' || !name) {
            throw new Error('named tool choice must identify a function');
        }
        const selected = tools.filter(tool => tool.name === name);
        if (selected.length !== 1) {
            throw new Error(`named tool choice ${name} is not available`);
        }
        return { tools: selected, toolMode: vscode.LanguageModelChatToolMode.Required };
    }
    throw new Error('tool_choice must be auto, none, required, or a named function');
}

function responsePath(url: string | undefined): string {
    if (!url) {
        return '';
    }
    try {
        return new URL(url, 'http://127.0.0.1').pathname;
    } catch {
        return '';
    }
}

function isResponsesPath(path: string): boolean {
    return path === '/responses' || path === '/v1/responses';
}

function parseResponsesRoute(path: string): ResponsesRoute | null {
    const match = /^(?:\/v1)?\/responses(?:\/([^/]+)(?:\/(cancel|input_items))?)?$/.exec(path);
    if (!match) {
        return null;
    }
    return {
        id: match[1] ? decodeURIComponent(match[1]) : undefined,
        action: match[2] as ResponsesRoute['action'] | undefined
    };
}

function readRequestBody(req: http.IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
        let body = '';
        let bodyBytes = 0;
        let settled = false;
        const timeout = setTimeout(() => {
            fail(new RequestBodyError(408, 'request body timed out'));
        }, REQUEST_BODY_TIMEOUT_MS);
        const finish = (callback: () => void) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timeout);
            callback();
        };
        const fail = (error: Error) => {
            finish(() => reject(error));
        };
        req.setEncoding('utf8');
        req.on('data', chunk => {
            bodyBytes += Buffer.byteLength(chunk, 'utf8');
            if (bodyBytes > REQUEST_BODY_MAX_BYTES) {
                fail(new RequestBodyError(
                    413,
                    `request body exceeds ${REQUEST_BODY_MAX_BYTES} bytes`
                ));
                req.destroy();
                return;
            }
            body += chunk;
        });
        req.on('end', () => finish(() => resolve(body)));
        req.on('aborted', () => fail(new RequestBodyError(400, 'request body aborted')));
        req.on('close', () => {
            if (!req.complete) {
                fail(new RequestBodyError(
                    400,
                    'request body connection closed before completion'
                ));
            }
        });
        req.on('error', error => fail(error));
    });
}

function writeRequestBodyError(res: http.ServerResponse, error: unknown): void {
    if (res.destroyed || res.writableEnded) {
        return;
    }
    const statusCode = error instanceof RequestBodyError ? error.statusCode : 400;
    res.writeHead(statusCode, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: String(error) }));
}

function responseSseEvent(event: ResponsesRecord): string {
    return `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`;
}

async function runResponses(
    parsed: ResponsesRecord,
    sink: ResponseEventSink,
    registerCancel: (cancel: () => void) => void
): Promise<ResponsesRecord> {
    const requestedModel = typeof parsed.model === 'string' ? parsed.model : undefined;
    const selector: vscode.LanguageModelChatSelector = requestedModel
        ? { id: requestedModel }
        : {};
    const models = await vscode.lm.selectChatModels(selector);
    if (models.length === 0) {
        throw new Error('No models available. Is Copilot signed in?');
    }

    const selectedModel = models.find(model => model.vendor === 'copilot') || models[0];
    const rawPreviousId = parsed.previous_response_id ?? parsed.previousResponseId;
    const previousResponseId = rawPreviousId === undefined || rawPreviousId === null
        || rawPreviousId === ''
        ? null
        : String(rawPreviousId);
    const previousState = previousResponseId ? getResponseState(previousResponseId) : undefined;
    if (previousResponseId && !previousState) {
        throw new Error(`unknown previous_response_id: ${previousResponseId}`);
    }

    const currentMessages: OpenAIMessage[] = [];
    if (typeof parsed.instructions === 'string' && parsed.instructions) {
        currentMessages.push({ role: 'system', content: parsed.instructions });
    }
    currentMessages.push(...responsesInputMessages(parsed.input));
    const conversation = [...(previousState?.messages ?? []), ...currentMessages];
    const customCalls = new Map<string, string>();
    const vscodeMessages = await toVSCodeMessages(conversation, customCalls);
    const requestTools = responsesTools(parsed.tools);
    const requestOptions = toVSCodeRequestOptions(
        parsed,
        requestTools,
        responsesToolChoice(parsed.tool_choice)
    );
    const responseIdValue = responseId('resp');
    const createdAt = Math.floor(Date.now() / 1000);
    const tokenSource = new vscode.CancellationTokenSource();
    registerCancel(() => tokenSource.cancel());
    activeResponseCancellations.set(responseIdValue, () => tokenSource.cancel());

    let sequenceNumber = 0;
    const emit = async (type: string, data: ResponsesRecord) => {
        await sink({ type, ...data, sequence_number: sequenceNumber++ });
    };
    const inProgress = responseObject(
        parsed,
        responseIdValue,
        selectedModel.id,
        previousResponseId,
        [],
        'in_progress',
        createdAt
    );
    await emit('response.created', { response: inProgress });
    await emit('response.in_progress', { response: inProgress });

    const streamOutput: Array<ResponsesRecord | undefined> = [];
    const toolCalls: NonNullable<OpenAIMessage['tool_calls']> = [];
    const streamedToolItems: Array<{
        item: ResponsesRecord;
        outputIndex: number;
    }> = [];
    const dataParts: vscode.LanguageModelDataPart[] = [];
    const textItemId = responseId('msg');
    let textOutputIndex = -1;
    let text = '';

    try {
        const response = await selectedModel.sendRequest(
            vscodeMessages,
            requestOptions,
            tokenSource.token
        );
        for await (const part of response.stream) {
            if (part instanceof vscode.LanguageModelTextPart) {
                if (textOutputIndex < 0) {
                    textOutputIndex = streamOutput.length;
                    streamOutput.push(undefined);
                    await emit('response.output_item.added', {
                        item_id: textItemId,
                        output_index: textOutputIndex,
                        item: responseMessageOutput(textItemId, '', 'in_progress')
                    });
                    await emit('response.content_part.added', {
                        item_id: textItemId,
                        output_index: textOutputIndex,
                        content_index: 0,
                        part: { type: 'output_text', text: '', annotations: [] }
                    });
                }
                text += part.value;
                await emit('response.output_text.delta', {
                    item_id: textItemId,
                    output_index: textOutputIndex,
                    content_index: 0,
                    delta: part.value
                });
            } else if (part instanceof vscode.LanguageModelToolCallPart) {
                const argumentsText = JSON.stringify(part.input);
                const itemId = responseId('fc');
                const outputIndex = streamOutput.length;
                const item = {
                    id: itemId,
                    type: 'function_call',
                    status: 'in_progress',
                    call_id: part.callId,
                    name: part.name,
                    arguments: ''
                };
                streamOutput.push(undefined);
                streamedToolItems.push({ item, outputIndex });
                toolCalls.push({
                    id: part.callId,
                    type: 'function',
                    function: {
                        name: part.name,
                        arguments: argumentsText
                    }
                });
                await emit('response.output_item.added', {
                    item_id: itemId,
                    output_index: outputIndex,
                    item
                });
                await emit('response.function_call_arguments.delta', {
                    item_id: itemId,
                    output_index: outputIndex,
                    delta: argumentsText
                });
                await emit('response.function_call_arguments.done', {
                    item_id: itemId,
                    output_index: outputIndex,
                    arguments: argumentsText,
                    name: part.name
                });
            } else if (isLanguageModelDataPart(part)) {
                const itemId = responseId('data');
                const outputIndex = streamOutput.length;
                const item = responseDataMessageOutput(itemId, part, 'in_progress');
                streamOutput.push(undefined);
                dataParts.push(part);
                await emit('response.output_item.added', {
                    item_id: itemId,
                    output_index: outputIndex,
                    item
                });
                await emit('response.content_part.added', {
                    item_id: itemId,
                    output_index: outputIndex,
                    content_index: 0,
                    part: responseDataPart(part)
                });
                const completedItem = responseDataMessageOutput(itemId, part, 'completed');
                streamOutput[outputIndex] = completedItem;
                await emit('response.content_part.done', {
                    item_id: itemId,
                    output_index: outputIndex,
                    content_index: 0,
                    part: responseDataPart(part)
                });
                await emit('response.output_item.done', {
                    item_id: itemId,
                    output_index: outputIndex,
                    item: completedItem
                });
            }
        }

        if (tokenSource.token.isCancellationRequested) {
            const cancelled = responseObject(
                parsed,
                responseIdValue,
                selectedModel.id,
                previousResponseId,
                [],
                'cancelled',
                createdAt
            );
            if (parsed.store !== false) {
                responseState.set(responseIdValue, {
                    messages: conversation,
                    response: cancelled,
                    expiresAt: Date.now() + RESPONSE_STATE_TTL_MS
                });
                pruneResponseState();
            }
            await emit('response.completed', { response: cancelled });
            return cancelled;
        }

        if (textOutputIndex >= 0) {
            const textItem = responseMessageOutput(textItemId, text, 'completed');
            streamOutput[textOutputIndex] = textItem;
            await emit('response.output_text.done', {
                item_id: textItemId,
                output_index: textOutputIndex,
                content_index: 0,
                text
            });
            await emit('response.content_part.done', {
                item_id: textItemId,
                output_index: textOutputIndex,
                content_index: 0,
                part: { type: 'output_text', text, annotations: [] }
            });
            await emit('response.output_item.done', {
                item_id: textItemId,
                output_index: textOutputIndex,
                item: textItem
            });
        }
        for (const streamedTool of streamedToolItems) {
            const completedItem: ResponsesRecord = {
                ...streamedTool.item,
                status: 'completed',
                arguments: toolCalls.find(
                    call => call.id === streamedTool.item.call_id
                )?.function?.arguments ?? ''
            };
            streamOutput[streamedTool.outputIndex] = completedItem;
            await emit('response.output_item.done', {
                item_id: String(completedItem.id),
                output_index: streamedTool.outputIndex,
                item: completedItem
            });
        }

        const output = streamOutput.filter(
            (item): item is ResponsesRecord => item !== undefined
        );
        const completed = responseObject(
            parsed,
            responseIdValue,
            selectedModel.id,
            previousResponseId,
            output,
            'completed',
            createdAt
        );
        const assistantMessage: OpenAIMessage = {
            role: 'assistant',
            content: dataParts.length
                ? [
                    ...(text ? [{ type: 'output_text', text }] : []),
                    ...dataParts.map(openAIDataPart)
                ]
                : text || null,
            ...(toolCalls.length ? { tool_calls: toolCalls } : {})
        };
        if (parsed.store !== false) {
            responseState.set(responseIdValue, {
                messages: [...conversation, assistantMessage],
                response: completed,
                expiresAt: Date.now() + RESPONSE_STATE_TTL_MS
            });
            pruneResponseState();
        }
        await emit('response.completed', { response: completed });
        return completed;
    } catch (error) {
        const failed = responseObject(
            parsed,
            responseIdValue,
            selectedModel.id,
            previousResponseId,
            [],
            'failed',
            createdAt
        );
        try {
            await emit('response.failed', {
                response: {
                    ...failed,
                    error: { message: String(error) }
                }
            });
        } catch {
            // The peer may have disconnected while the upstream failed.
        }
        throw error;
    } finally {
        activeResponseCancellations.delete(responseIdValue);
        tokenSource.dispose();
    }
}

async function handleResponses(req: http.IncomingMessage, res: http.ServerResponse) {
    let parsed: ResponsesRecord;
    try {
        const raw = JSON.parse(await readRequestBody(req));
        parsed = asRecord(raw) ?? (() => { throw new Error('request body must be an object'); })();
    } catch (error) {
        writeRequestBodyError(res, error);
        return;
    }

    const stream = parsed.stream === true;
    if (stream) {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive'
        });
    }

    try {
        const completed = await runResponses(
            parsed,
            event => {
                if (stream && !res.writableEnded) {
                    res.write(responseSseEvent(event));
                }
            },
            cancel => {
                res.on('close', () => {
                    if (!res.writableEnded) {
                        cancel();
                    }
                });
            }
        );
        if (stream) {
            if (!res.writableEnded) {
                res.write('data: [DONE]\n\n');
                res.end();
            }
        } else {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(completed));
        }
    } catch (error) {
        if (res.headersSent) {
            if (!res.writableEnded) {
                res.write(responseSseEvent({
                    type: 'error',
                    error: { message: String(error) }
                }));
                res.write('data: [DONE]\n\n');
                res.end();
            }
        } else {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: String(error) }));
        }
    }
}

function rawWebSocketText(data: RawData): string {
    if (Array.isArray(data)) {
        return Buffer.concat(data).toString('utf8');
    }
    if (data instanceof ArrayBuffer) {
        return Buffer.from(data).toString('utf8');
    }
    return data.toString('utf8');
}

function handleResponsesWebSocket(socket: WebSocket) {
    let handled = false;
    let cancel: (() => void) | null = null;
    socket.on('close', () => cancel?.());
    socket.on('message', data => {
        if (handled) {
            socket.close(1008, 'only one response request is supported');
            return;
        }
        handled = true;
        void (async () => {
            try {
                const envelope = asRecord(JSON.parse(rawWebSocketText(data)));
                if (!envelope) {
                    throw new Error('WebSocket request body must be an object');
                }
                const nestedResponse = asRecord(envelope.response);
                const parsed = nestedResponse
                    ? { ...envelope, ...nestedResponse }
                    : envelope;
                await runResponses(
                    parsed,
                    event => {
                        if (socket.readyState === WebSocket.OPEN) {
                            socket.send(JSON.stringify(event));
                        }
                    },
                    value => { cancel = value; }
                );
                if (socket.readyState === WebSocket.OPEN) {
                    socket.close(1000, 'response completed');
                }
            } catch (error) {
                if (socket.readyState === WebSocket.OPEN) {
                    socket.send(JSON.stringify({
                        type: 'error',
                        error: { message: String(error) }
                    }));
                    socket.close(1011, 'response failed');
                }
            }
        })();
    });
}

function streamChunk(model: string, delta: object, finishReason: string | null = null): string {
    return `data: ${JSON.stringify({
        object: 'chat.completion.chunk',
        model,
        choices: [{ index: 0, delta, finish_reason: finishReason }]
    })}\n\n`;
}

async function handleChatCompletion(req: http.IncomingMessage, res: http.ServerResponse) {
    let selectedModelId = '';
    let tokenSource: vscode.CancellationTokenSource | undefined;
    try {
        const body = await readRequestBody(req);
        const parsed = JSON.parse(body);
            const { model, messages, stream, tools, tool_choice: toolChoice } = parsed;

            if (!messages || !Array.isArray(messages)) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: '"messages" is required and must be an array' }));
                return;
            }

            const selector: vscode.LanguageModelChatSelector = model ? { id: model } : {};
            const models = await vscode.lm.selectChatModels(selector);

            if (models.length === 0) {
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'No models available. Is Copilot signed in?' }));
                return;
            }

            // Prefer 'copilot' vendor, then others
            const selectedModel = models.find(m => m.vendor === 'copilot') || models[0];
            selectedModelId = selectedModel.id;
            const customCalls = new Map<string, string>();
            const vscodeMessages = await toVSCodeMessages(
                messages as OpenAIMessage[],
                customCalls
            );
            const requestOptions: vscode.LanguageModelChatRequestOptions =
                toVSCodeRequestOptions(parsed, tools, toolChoice);

            console.log(`Copilot LM Proxy: Using model id=${selectedModel.id} family=${selectedModel.family} vendor=${selectedModel.vendor}`);
            console.log(`Copilot LM Proxy: Sending ${vscodeMessages.length} messages, stream=${stream}`);

            tokenSource = new vscode.CancellationTokenSource();

            // A completed request body also emits close. Cancel only when the
            // response peer disappears before this handler finishes writing.
            res.on('close', () => {
                if (!res.writableEnded) {
                    tokenSource?.cancel();
                }
            });

            const dataParts: vscode.LanguageModelDataPart[] = [];
            if (stream) {
                res.writeHead(200, {
                    'Content-Type': 'text/event-stream',
                    'Cache-Control': 'no-cache',
                    'Connection': 'keep-alive'
                });

                const response = await selectedModel.sendRequest(
                    vscodeMessages,
                    requestOptions,
                    tokenSource.token
                );
                let chunkCount = 0;
                let toolCallCount = 0;
                for await (const part of response.stream) {
                    if (part instanceof vscode.LanguageModelTextPart) {
                        chunkCount++;
                        res.write(streamChunk(selectedModel.id, { content: part.value }));
                    } else if (part instanceof vscode.LanguageModelToolCallPart) {
                        const index = toolCallCount++;
                        res.write(streamChunk(selectedModel.id, {
                            tool_calls: [{
                                index,
                                id: part.callId,
                                type: 'function',
                                function: {
                                    name: part.name,
                                    arguments: JSON.stringify(part.input)
                                }
                            }]
                        }));
                    } else if (isLanguageModelDataPart(part)) {
                        dataParts.push(part);
                        res.write(streamChunk(selectedModel.id, {
                            content: [openAIDataPart(part)]
                        }));
                    }
                }
                console.log(`Copilot LM Proxy: Stream finished with ${chunkCount} text chunks and ${toolCallCount} tool calls`);
                res.write(streamChunk(
                    selectedModel.id,
                    {},
                    toolCallCount ? 'tool_calls' : 'stop'
                ));
                res.write('data: [DONE]\n\n');
                res.end();
            } else {
                console.log(`Copilot LM Proxy: Calling sendRequest...`);
                let response;
                try {
                    response = await selectedModel.sendRequest(
                        vscodeMessages,
                        requestOptions,
                        tokenSource.token
                    );
                    console.log(`Copilot LM Proxy: sendRequest returned, response type: ${typeof response}, keys: ${Object.keys(response)}`);
                } catch (sendErr: any) {
                    console.error(`Copilot LM Proxy: sendRequest threw:`, sendErr);
                    console.error(`Copilot LM Proxy: cause:`, sendErr?.cause);
                    console.error(`Copilot LM Proxy: code:`, sendErr?.code);
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: `sendRequest failed: ${sendErr}`, code: sendErr?.code }));
                    return;
                }
                let fullResponse = '';
                let chunkCount = 0;
                const toolCalls: object[] = [];
                try {
                    for await (const part of response.stream) {
                        if (part instanceof vscode.LanguageModelTextPart) {
                            chunkCount++;
                            fullResponse += part.value;
                        } else if (part instanceof vscode.LanguageModelToolCallPart) {
                            toolCalls.push({
                                id: part.callId,
                                type: 'function',
                                function: {
                                    name: part.name,
                                    arguments: JSON.stringify(part.input)
                                }
                            });
                        } else if (isLanguageModelDataPart(part)) {
                            dataParts.push(part);
                        }
                    }
                } catch (iterErr: any) {
                    console.error(`Copilot LM Proxy: stream iteration error after ${chunkCount} chunks:`, iterErr);
                    throw new Error('Language model stream failed');
                }
                console.log(`Copilot LM Proxy: Non-stream finished with ${chunkCount} chunks, response length=${fullResponse.length}`);

                const responseContent = dataParts.length
                    ? [
                        ...(fullResponse ? [{ type: 'text', text: fullResponse }] : []),
                        ...dataParts.map(openAIDataPart)
                    ]
                    : fullResponse || null;
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    id: `chatcmpl-${Date.now()}`,
                    object: 'chat.completion',
                    model: selectedModel.id,
                    choices: [{
                        index: 0,
                        message: {
                            role: 'assistant',
                            content: responseContent,
                            ...(toolCalls.length ? { tool_calls: toolCalls } : {})
                        },
                        finish_reason: toolCalls.length ? 'tool_calls' : 'stop'
                    }]
                }));
            }
    } catch (error) {
        console.error('Copilot LM Proxy error:', error);
        if (error instanceof RequestBodyError) {
            writeRequestBodyError(res, error);
            return;
        }
        if (res.headersSent) {
            if (!res.writableEnded) {
                try {
                    res.write(`data: ${JSON.stringify({
                        object: 'error',
                        model: selectedModelId,
                        error: {
                            type: 'upstream_error',
                            message: 'Language model stream failed'
                        }
                    })}\n\n`);
                    res.write('data: [DONE]\n\n');
                    res.end();
                } catch {
                    res.destroy();
                }
            }
        } else if (!res.destroyed && !res.writableEnded) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: String(error) }));
        }
    } finally {
        tokenSource?.dispose();
    }
}

function updateStatusBar(state: ProxyState) {
    currentState = state;
    switch (state) {
        case 'running':
            statusBarItem.text = '$(radio-tower) Copilot LM Proxy';
            statusBarItem.tooltip = `Copilot LM Proxy running on port ${getPort()}. Click to view the proxy surface.`;
            statusBarItem.backgroundColor = undefined;
            break;
        case 'standby':
            statusBarItem.text = '$(eye) Copilot LM Proxy (standby)';
            statusBarItem.tooltip = `Another process is using port ${getPort()}. Click to view the proxy surface.`;
            statusBarItem.backgroundColor = undefined;
            break;
        case 'stopped':
            statusBarItem.text = '$(circle-slash) Copilot LM Proxy';
            statusBarItem.tooltip = 'Copilot LM Proxy stopped. Click to view the proxy surface.';
            statusBarItem.backgroundColor = undefined;
            break;
        case 'error':
            statusBarItem.text = '$(error) Copilot LM Proxy';
            statusBarItem.tooltip = `Port ${getPort()} blocked. Click to view the proxy surface.`;
            statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
            break;
    }
    statusBarItem.show();
}

/**
 * Check if something is already listening on the port and responding to requests.
 * Returns true if another healthy proxy is running.
 */
function checkExistingProxy(): Promise<boolean> {
    return new Promise((resolve) => {
        const req = http.get(`http://127.0.0.1:${getPort()}/health`, { timeout: 2000 }, (res) => {
            let data = '';
            res.on('data', chunk => { data += chunk; });
            res.on('end', () => {
                try {
                    const parsed = JSON.parse(data);
                    resolve(parsed.status === 'ok');
                } catch {
                    resolve(false);
                }
            });
        });
        req.on('error', () => resolve(false));
        req.on('timeout', () => { req.destroy(); resolve(false); });
    });
}

/**
 * Enter standby mode: periodically check if the port becomes available,
 * and take over when it does.
 */
function enterStandby() {
    stopStandby();
    updateStatusBar('standby');
    console.log('Copilot LM Proxy: Entering non-destructive standby mode (port is in use)');

    standbyTimer = setInterval(async () => {
        const alive = await checkExistingProxy();
        if (!alive) {
            console.log('Copilot LM Proxy: Existing proxy gone, attempting to take over...');
            stopStandby();
            startServer();
        }
    }, 10000); // Check every 10 seconds
}

function stopStandby() {
    if (standbyTimer) {
        clearInterval(standbyTimer);
        standbyTimer = null;
    }
}

function disposeResponseWebSocketServer() {
    if (!responseWebSocketServer) {
        return;
    }
    for (const client of responseWebSocketServer.clients) {
        client.close(1001, 'proxy stopped');
    }
    responseWebSocketServer.close();
    responseWebSocketServer = null;
}

function handleUpgrade(
    req: http.IncomingMessage,
    socket: import('net').Socket,
    head: Buffer
) {
    if (!responseWebSocketServer || !isResponsesPath(responsePath(req.url))) {
        socket.destroy();
        return;
    }
    responseWebSocketServer.handleUpgrade(req, socket, head, client => {
        responseWebSocketServer?.emit('connection', client, req);
    });
}

function startServer() {
    if (server) {
        disposeResponseWebSocketServer();
        server.close();
        server = null;
    }
    stopStandby();

    server = http.createServer(handleRequest);
    server.headersTimeout = SERVER_HEADERS_TIMEOUT_MS;
    server.requestTimeout = SERVER_REQUEST_TIMEOUT_MS;
    server.keepAliveTimeout = SERVER_KEEP_ALIVE_TIMEOUT_MS;
    responseWebSocketServer = new WebSocketServer({ noServer: true });
    responseWebSocketServer.on('connection', socket => handleResponsesWebSocket(socket));
    server.on('upgrade', handleUpgrade);
    server.listen(getPort(), '127.0.0.1', () => {
        updateStatusBar('running');
        vscode.window.showInformationMessage(`Copilot LM Proxy started on http://127.0.0.1:${getPort()}`);
        console.log(`Copilot LM Proxy listening on port ${getPort()}`);
    });

    server.on('error', (err: NodeJS.ErrnoException) => {
        disposeResponseWebSocketServer();
        server = null;
        if (err.code === 'EADDRINUSE') {
            // This extension shares its process with Copilot and other extensions.
            // Never terminate a port owner: it may be another VS Code extension host.
            enterStandby();
        } else {
            updateStatusBar('error');
            vscode.window.showErrorMessage(`Copilot LM Proxy error: ${err.message}`);
        }
    });
}

function stopServer() {
    stopStandby();
    disposeResponseWebSocketServer();
    if (server) {
        server.close();
        server = null;
    }
    updateStatusBar('stopped');
    vscode.window.showInformationMessage('Copilot LM Proxy stopped');
}

export function deactivate() {
    stopStandby();
    disposeResponseWebSocketServer();
    if (server) {
        server.close();
        server = null;
    }
}
