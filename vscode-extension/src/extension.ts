import * as vscode from 'vscode';
import * as http from 'http';
import { execSync } from 'child_process';

let server: http.Server | null = null;
let statusBarItem: vscode.StatusBarItem;
let standbyTimer: ReturnType<typeof setInterval> | null = null;

function getPort(): number {
    const config = vscode.workspace.getConfiguration('copilot-lm-proxy');
    return config.get<number>('port', 19823);
}

type ProxyState = 'running' | 'standby' | 'stopped' | 'error';
let currentState: ProxyState = 'stopped';

export function activate(context: vscode.ExtensionContext) {
    console.log('Copilot LM Proxy extension activated');

    statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    statusBarItem.command = 'copilot-lm-proxy.start';
    context.subscriptions.push(statusBarItem);
    updateStatusBar('stopped');

    startServer();

    context.subscriptions.push(
        vscode.commands.registerCommand('copilot-lm-proxy.start', () => startServer()),
        vscode.commands.registerCommand('copilot-lm-proxy.stop', stopServer)
    );
}

async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

    if (req.method === 'OPTIONS') {
        res.writeHead(200);
        res.end();
        return;
    }

    if (req.url === '/health' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', pid: process.pid }));
        return;
    }

    if (req.url === '/v1/models' && (req.method === 'GET' || req.method === 'POST')) {
        await handleListModels(res);
        return;
    }

    if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Method not allowed' }));
        return;
    }

    if (req.url === '/v1/chat/completions') {
        await handleChatCompletion(req, res);
    } else if (req.url === '/v1/debug') {
        await handleDebug(req, res);
    } else {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
    }
}

async function handleDebug(req: http.IncomingMessage, res: http.ServerResponse) {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
        try {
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
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: String(error), code: error?.code, cause: String(error?.cause) }));
        }
    });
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
            maxInputTokens: m.maxInputTokens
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

function toVSCodeMessage(message: OpenAIMessage): vscode.LanguageModelChatMessage {
    const text = messageText(message.content);
    if (message.role === 'assistant') {
        const parts: Array<vscode.LanguageModelTextPart | vscode.LanguageModelToolCallPart> = [];
        if (text) {
            parts.push(new vscode.LanguageModelTextPart(text));
        }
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
                parts.push(new vscode.LanguageModelToolCallPart(
                    callId,
                    name,
                    { input: call.custom.input }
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
            return vscode.LanguageModelChatMessage.User([
                new vscode.LanguageModelToolResultPart(
                    callId,
                    [new vscode.LanguageModelTextPart(text)]
                )
            ]);
        }
    }
    if (message.role === 'system' || message.role === 'developer') {
        return vscode.LanguageModelChatMessage.User(`[System] ${text}`);
    }
    return vscode.LanguageModelChatMessage.User(text);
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

function streamChunk(model: string, delta: object, finishReason: string | null = null): string {
    return `data: ${JSON.stringify({
        object: 'chat.completion.chunk',
        model,
        choices: [{ index: 0, delta, finish_reason: finishReason }]
    })}\n\n`;
}

async function handleChatCompletion(req: http.IncomingMessage, res: http.ServerResponse) {
    let body = '';
    req.on('data', chunk => { body += chunk; });

    req.on('end', async () => {
        let selectedModelId = '';
        let tokenSource: vscode.CancellationTokenSource | undefined;
        try {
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
            const vscodeMessages = (messages as OpenAIMessage[]).map(toVSCodeMessage);
            const requestOptions: vscode.LanguageModelChatRequestOptions =
                toVSCodeToolRequest(tools, toolChoice);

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
                        }
                    }
                } catch (iterErr: any) {
                    console.error(`Copilot LM Proxy: stream iteration error after ${chunkCount} chunks:`, iterErr);
                    // Still return what we got
                }
                console.log(`Copilot LM Proxy: Non-stream finished with ${chunkCount} chunks, response length=${fullResponse.length}`);

                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    id: `chatcmpl-${Date.now()}`,
                    object: 'chat.completion',
                    model: selectedModel.id,
                    choices: [{
                        index: 0,
                        message: {
                            role: 'assistant',
                            content: fullResponse || null,
                            ...(toolCalls.length ? { tool_calls: toolCalls } : {})
                        },
                        finish_reason: toolCalls.length ? 'tool_calls' : 'stop'
                    }]
                }));
            }
        } catch (error) {
            console.error('Copilot LM Proxy error:', error);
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
            } else {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: String(error) }));
            }
        } finally {
            tokenSource?.dispose();
        }
    });
}

function updateStatusBar(state: ProxyState) {
    currentState = state;
    switch (state) {
        case 'running':
            statusBarItem.text = '$(radio-tower) Copilot LM Proxy';
            statusBarItem.tooltip = `Copilot LM Proxy running on port ${getPort()}`;
            statusBarItem.backgroundColor = undefined;
            break;
        case 'standby':
            statusBarItem.text = '$(eye) Copilot LM Proxy (standby)';
            statusBarItem.tooltip = `Another VS Code window is serving on port ${getPort()}. Click to retry.`;
            statusBarItem.backgroundColor = undefined;
            break;
        case 'stopped':
            statusBarItem.text = '$(circle-slash) Copilot LM Proxy';
            statusBarItem.tooltip = 'Copilot LM Proxy stopped. Click to start.';
            statusBarItem.backgroundColor = undefined;
            break;
        case 'error':
            statusBarItem.text = '$(error) Copilot LM Proxy';
            statusBarItem.tooltip = `Port ${getPort()} blocked. Click to retry.`;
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
    console.log('Copilot LM Proxy: Entering standby mode (another instance is serving)');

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

/**
 * Attempt to kill whatever process is holding the given port.
 * Returns true if a process was found and killed.
 */
function killPortHolder(port: number): boolean {
    try {
        const platform = process.platform;
        let pids: string[] = [];

        if (platform === 'win32') {
            // netstat -ano | findstr :PORT | findstr LISTENING
            const out = execSync(
                `netstat -ano | findstr ":${port}" | findstr LISTENING`,
                { encoding: 'utf8', timeout: 5000 }
            );
            // Last column is PID
            for (const line of out.trim().split('\n')) {
                const pid = line.trim().split(/\s+/).pop();
                if (pid && /^\d+$/.test(pid) && pid !== '0') {
                    pids.push(pid);
                }
            }
            for (const pid of [...new Set(pids)]) {
                try {
                    execSync(`taskkill /F /PID ${pid}`, { timeout: 5000 });
                    console.log(`Copilot LM Proxy: Killed PID ${pid} on port ${port} (Windows)`);
                } catch { /* already dead */ }
            }
        } else {
            // macOS / Linux: lsof -ti:PORT
            const out = execSync(`lsof -ti:${port}`, { encoding: 'utf8', timeout: 5000 });
            pids = out.trim().split('\n').filter(p => /^\d+$/.test(p));
            for (const pid of pids) {
                try {
                    process.kill(Number(pid), 'SIGKILL');
                    console.log(`Copilot LM Proxy: Killed PID ${pid} on port ${port}`);
                } catch { /* already dead */ }
            }
        }
        return pids.length > 0;
    } catch {
        // lsof/netstat found nothing — port not actually held
        return false;
    }
}

function startServer(retries = 3) {
    if (server) {
        server.close();
        server = null;
    }
    stopStandby();

    server = http.createServer(handleRequest);
    server.listen(getPort(), '127.0.0.1', () => {
        updateStatusBar('running');
        vscode.window.showInformationMessage(`Copilot LM Proxy started on http://127.0.0.1:${getPort()}`);
        console.log(`Copilot LM Proxy listening on port ${getPort()}`);
    });

    server.on('error', async (err: NodeJS.ErrnoException) => {
        server = null;
        if (err.code === 'EADDRINUSE') {
            // Check if a healthy proxy is already running (another window)
            const alive = await checkExistingProxy();
            if (alive) {
                // Another window is serving — go into standby silently
                enterStandby();
                return;
            }

            // Port is held by a dead/unresponsive process — kill it and retry
            console.log(`Copilot LM Proxy: Port ${getPort()} blocked by unresponsive process, attempting cleanup...`);
            const killed = killPortHolder(getPort());

            if (killed && retries > 0) {
                console.log(`Copilot LM Proxy: Killed blocking process, retrying in 1s...`);
                updateStatusBar('error');
                setTimeout(() => startServer(retries - 1), 1000);
            } else if (retries > 0) {
                const delay = (4 - retries) * 1000;
                console.log(`Copilot LM Proxy: Port ${getPort()} still busy, retrying in ${delay}ms (${retries} left)...`);
                updateStatusBar('error');
                setTimeout(() => startServer(retries - 1), delay);
            } else {
                updateStatusBar('error');
                vscode.window.showErrorMessage(
                    `Copilot LM Proxy: Port ${getPort()} is still blocked after cleanup attempts. ` +
                    `Try reloading VS Code.`,
                    'Retry'
                ).then(choice => {
                    if (choice === 'Retry') { startServer(); }
                });
            }
        } else {
            updateStatusBar('error');
            vscode.window.showErrorMessage(`Copilot LM Proxy error: ${err.message}`);
        }
    });
}

function stopServer() {
    stopStandby();
    if (server) {
        server.close();
        server = null;
    }
    updateStatusBar('stopped');
    vscode.window.showInformationMessage('Copilot LM Proxy stopped');
}

export function deactivate() {
    stopStandby();
    if (server) {
        server.close();
        server = null;
    }
}
