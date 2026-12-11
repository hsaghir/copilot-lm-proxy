const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const Module = require('node:module');
const test = require('node:test');
const { WebSocket } = require('ws');

const port = 20000 + (process.pid % 20000);
let observed;
let sendCount = 0;
let cancelCount = 0;
const notifications = [];
const registeredCommands = new Map();
let lastStatusBarItem;

class LanguageModelTextPart {
    constructor(value) { this.value = value; }
}

class LanguageModelToolCallPart {
    constructor(callId, name, input) {
        this.callId = callId;
        this.name = name;
        this.input = input;
    }
}

class LanguageModelToolResultPart {
    constructor(callId, content) {
        this.callId = callId;
        this.content = content;
    }
}

class LanguageModelDataPart {
    constructor(data, mimeType) {
        this.data = data;
        this.mimeType = mimeType;
    }
}

const vscode = {
    CancellationTokenSource: class {
        constructor() { this.token = { isCancellationRequested: false }; }
        dispose() {}
        cancel() {
            cancelCount++;
            this.token.isCancellationRequested = true;
        }
    },
    LanguageModelChatMessage: {
        Assistant: content => ({ role: 'assistant', content }),
        User: content => ({ role: 'user', content })
    },
    LanguageModelTextPart,
    LanguageModelToolCallPart,
    LanguageModelToolResultPart,
    LanguageModelDataPart,
    LanguageModelChatToolMode: { Auto: 1, Required: 2 },
    StatusBarAlignment: { Right: 1 },
    ThemeColor: class {},
    commands: {
        registerCommand: (name, callback) => {
            registeredCommands.set(name, callback);
            return { dispose() { registeredCommands.delete(name); } };
        }
    },
    lm: {
        selectChatModels: async () => [{
            id: 'gpt-5.4',
            family: 'gpt-5.4',
            vendor: 'copilot',
            version: 'gpt-5.4',
            maxInputTokens: 100000,
            sendRequest: async (messages, options, token) => {
                sendCount++;
                observed = { messages, options };
                const serializedMessages = JSON.stringify(messages);
                const failStream = serializedMessages.includes('Break stream');
                if (serializedMessages.includes('stress-delay')) {
                    await new Promise(resolve => setTimeout(resolve, 10));
                }
                return {
                    stream: (async function* () {
                        await new Promise(resolve => setImmediate(resolve));
                        if (token.isCancellationRequested) { return; }
                        if (failStream) {
                            if (serializedMessages.includes('after a tool call')) {
                                yield new LanguageModelToolCallPart('failed-call', 'edit_file', { path: 'app.py' });
                            } else if (!serializedMessages.includes('before any part')) {
                                yield new LanguageModelTextPart('partial');
                            }
                            throw new Error('simulated stream failure');
                        }
                        if (JSON.stringify(messages).includes('Responses')) {
                            yield new LanguageModelTextPart('response text');
                        }
                        if (JSON.stringify(messages).includes('Emit data')) {
                            yield new LanguageModelDataPart(
                                Uint8Array.from([1, 2, 3]),
                                'image/png'
                            );
                        }
                        yield new LanguageModelToolCallPart(
                            'call-new',
                            'edit_file',
                            { path: 'app.py', value: 2 }
                        );
                    })()
                };
            }
        }]
    },
    window: {
        createStatusBarItem: () => {
            lastStatusBarItem = { show() {} };
            return lastStatusBarItem;
        },
        showErrorMessage: async () => undefined,
        showInformationMessage: async message => {
            notifications.push(String(message));
        }
    },
    workspace: {
        getConfiguration: () => ({ get: (_name, fallback) => port ?? fallback })
    }
};

const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
    if (request === 'vscode') { return vscode; }
    return originalLoad.call(this, request, parent, isMain);
};
const extension = require('../out/extension.js');
Module._load = originalLoad;

async function waitForServer() {
    for (let attempt = 0; attempt < 50; attempt++) {
        try {
            const response = await fetch(`http://127.0.0.1:${port}/health`);
            if (response.ok) { return; }
        } catch {}
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('proxy test server did not start');
}

test('port contention code cannot terminate another process', () => {
    const compiled = fs.readFileSync(require.resolve('../out/extension.js'), 'utf8');
    assert.doesNotMatch(compiled, /child_process|process\.kill|SIGKILL|taskkill \/F|lsof -ti/);
});

test('status bar click shows the proxy surface', async () => {
    notifications.length = 0;
    extension.activate({ subscriptions: [] });
    try {
        await waitForServer();
        assert.equal(lastStatusBarItem.command, 'copilot-lm-proxy.showSurface');
        await registeredCommands.get('copilot-lm-proxy.showSurface')();
        const notification = notifications.at(-1);
        assert.match(notification, /HTTP: \/health \| \/v1\/models \| \/v1\/chat\/completions \(stream\/tools\)/);
        assert.match(notification, /Responses: \/responses \| \/v1\/responses \(HTTP\/SSE\)/);
        assert.match(notification, /WebSocket: \/responses \| \/v1\/responses/);
        assert.match(notification, /Images: image_url\/input_image via data\/http\(s\) \(10 MiB\/part\)/);
        assert.match(notification, /previous_response_id \(memory, 30m\)/);
        assert.match(notification, /Python: sync\/async chat, streaming, models, health/);
        assert.match(notification, /Docs: README\.md > Responses API \/ multimodal input/);
    } finally {
        extension.deactivate();
    }
});

test('oversized declared request bodies are rejected immediately', async () => {
    extension.activate({ subscriptions: [] });
    try {
        await waitForServer();
        const result = await new Promise((resolve, reject) => {
            const request = http.request({
                host: '127.0.0.1',
                port,
                path: '/v1/responses',
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': 32 * 1024 * 1024 + 1
                }
            }, response => {
                response.resume();
                response.on('end', () => resolve(response.statusCode));
            });
            request.on('error', reject);
            request.end();
        });
        assert.equal(result, 413);
    } finally {
        extension.deactivate();
    }
});

test('streaming response preserves concrete model and tool protocol', async () => {
    extension.activate({ subscriptions: [] });
    try {
        await waitForServer();
        const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: 'gpt-5.4',
                stream: true,
                tools: [{
                    type: 'function',
                    function: {
                        name: 'edit_file',
                        description: 'Edit one file',
                        parameters: { type: 'object' }
                    }
                }],
                messages: [
                    { role: 'system', content: 'Be precise.' },
                    {
                        role: 'assistant',
                        content: null,
                        tool_calls: [{
                            id: 'call-old',
                            type: 'function',
                            function: { name: 'read_file', arguments: '{"path":"app.py"}' }
                        }]
                    },
                    { role: 'tool', tool_call_id: 'call-old', content: 'VALUE = 1' },
                    {
                        role: 'assistant',
                        content: null,
                        tool_calls: [{
                            id: 'call-custom',
                            type: 'custom',
                            custom: {
                                name: 'apply_patch',
                                input: '*** Begin Patch\n*** End Patch'
                            }
                        }]
                    },
                    { role: 'tool', tool_call_id: 'call-custom', content: 'Modified app.py' },
                    { role: 'user', content: 'Fix it.' }
                ]
            })
        });
        assert.equal(response.status, 200);
        const events = (await response.text())
            .split('\n')
            .filter(line => line.startsWith('data: {'))
            .map(line => JSON.parse(line.slice(6)));

        assert.ok(events.length >= 2);
        assert.ok(events.every(event => event.model === 'gpt-5.4'));
        assert.deepEqual(events[0].choices[0].delta.tool_calls, [{
            index: 0,
            id: 'call-new',
            type: 'function',
            function: {
                name: 'edit_file',
                arguments: '{"path":"app.py","value":2}'
            }
        }]);
        assert.equal(events.at(-1).choices[0].finish_reason, 'tool_calls');
        for (let turn = 0; turn < 3; turn++) {
            await new Promise(resolve => setImmediate(resolve));
        }
        assert.equal(cancelCount, 0);
        assert.equal(observed.options.tools[0].name, 'edit_file');
        assert.equal(observed.options.toolMode, vscode.LanguageModelChatToolMode.Auto);
        assert.ok(observed.messages[1].content[0] instanceof LanguageModelToolCallPart);
        assert.ok(observed.messages[2].content[0] instanceof LanguageModelToolResultPart);
        assert.ok(observed.messages[3].content[0] instanceof LanguageModelTextPart);
        assert.equal(
            observed.messages[3].content[0].value,
            '[Custom tool call: apply_patch]\n*** Begin Patch\n*** End Patch'
        );
        assert.equal(
            observed.messages[4].content,
            '[Custom tool result: apply_patch]\nModified app.py'
        );

        const required = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: 'gpt-5.4',
                tool_choice: 'required',
                tools: [{
                    type: 'function',
                    function: { name: 'edit_file', parameters: { type: 'object' } }
                }],
                messages: [{ role: 'user', content: 'Fix it.' }]
            })
        });
        assert.equal(required.status, 200);
        assert.equal(observed.options.toolMode, vscode.LanguageModelChatToolMode.Required);

        const broken = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: 'gpt-5.4',
                stream: true,
                messages: [{ role: 'user', content: 'Break stream.' }]
            }),
            signal: AbortSignal.timeout(1000)
        });
        assert.equal(broken.status, 200);
        const brokenBody = await broken.text();
        assert.match(brokenBody, /"type":"upstream_error"/);
        assert.match(brokenBody, /data: \[DONE\]/);

        const malformed = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: 'gpt-5.4',
                messages: [{
                    role: 'assistant',
                    tool_calls: [{
                        id: 'bad-call',
                        type: 'function',
                        function: { name: 'edit_file', arguments: '{not-json}' }
                    }]
                }]
            })
        });
        assert.equal(malformed.status, 500);
        assert.equal(sendCount, 3);
    } finally {
        extension.deactivate();
    }
});

test('non-streaming provider failures never return partial success', async context => {
    extension.activate({ subscriptions: [] });
    try {
        await waitForServer();
        for (const prompt of ['Break stream before any part.', 'Break stream.', 'Break stream after a tool call.']) {
            await context.test(prompt, async () => {
                const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        model: 'gpt-5.4',
                        stream: false,
                        messages: [{ role: 'user', content: prompt }]
                    }),
                    signal: AbortSignal.timeout(1000)
                });
                assert.equal(response.status, 500);
                assert.deepEqual(await response.json(), { error: 'Error: Language model stream failed' });
            });
        }
    } finally {
        extension.deactivate();
    }
});

test('Responses API supports chained HTTP state and WebSocket events', async () => {
    extension.activate({ subscriptions: [] });
    try {
        await waitForServer();
        const models = await fetch(`http://127.0.0.1:${port}/v1/models`);
        assert.equal(models.status, 200);
        const modelList = await models.json();
        assert.deepEqual(modelList.data[0].supported_endpoints, [
            '/chat/completions',
            '/responses',
            'ws:/responses'
        ]);

        const first = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: 'gpt-5.4',
                input: 'Responses first turn.'
            })
        });
        assert.equal(first.status, 200);
        const firstBody = await first.json();
        assert.match(firstBody.id, /^resp_/);
        assert.equal(firstBody.status, 'completed');
        assert.equal(firstBody.output[0].type, 'message');

        const second = await fetch(`http://127.0.0.1:${port}/responses`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: 'gpt-5.4',
                previous_response_id: firstBody.id,
                stream: true,
                input: 'Responses second turn.'
            })
        });
        assert.equal(second.status, 200);
        const secondBody = await second.text();
        const secondEvents = secondBody
            .split('\n\n')
            .filter(block => block.includes('data: {'))
            .map(block => JSON.parse(block.split('\n').find(line => line.startsWith('data: ')).slice(6)));
        assert.ok(secondEvents.some(event => event.type === 'response.output_text.delta'));
        assert.equal(secondEvents.at(-1).type, 'response.completed');
        assert.equal(secondEvents.at(-1).response.previous_response_id, firstBody.id);
        assert.match(secondBody, /data: \[DONE\]/);

        const retrieved = await fetch(
            `http://127.0.0.1:${port}/v1/responses/${firstBody.id}`
        );
        assert.equal(retrieved.status, 200);
        assert.equal((await retrieved.json()).id, firstBody.id);

        const inputItems = await fetch(
            `http://127.0.0.1:${port}/v1/responses/${firstBody.id}/input_items`
        );
        assert.equal(inputItems.status, 200);
        assert.equal((await inputItems.json()).object, 'list');

        const deleted = await fetch(
            `http://127.0.0.1:${port}/v1/responses/${firstBody.id}`,
            { method: 'DELETE' }
        );
        assert.equal(deleted.status, 200);
        assert.equal((await deleted.json()).deleted, true);

        const socketEvents = await new Promise((resolve, reject) => {
            const events = [];
            const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/responses`);
            socket.on('open', () => socket.send(JSON.stringify({
                model: 'gpt-5.4',
                stream: true,
                input: 'Responses websocket turn.'
            })));
            socket.on('message', data => events.push(JSON.parse(data.toString())));
            socket.on('close', () => resolve(events));
            socket.on('error', reject);
        });
        assert.ok(socketEvents.some(event => event.type === 'response.created'));
        assert.ok(socketEvents.some(event => event.type === 'response.output_text.delta'));
        assert.equal(socketEvents.at(-1).type, 'response.completed');
    } finally {
        extension.deactivate();
    }
});

test('request options and data parts reach the language model boundary', async () => {
    extension.activate({ subscriptions: [] });
    try {
        await waitForServer();
        const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: 'gpt-5.4',
                temperature: 0.2,
                max_tokens: 42,
                reasoning_effort: 'low',
                response_format: { type: 'json_object' },
                messages: [{
                    role: 'user',
                    content: [
                        { type: 'text', text: 'Emit data' },
                        {
                            type: 'image_url',
                            image_url: { url: 'data:image/png;base64,AQI=' }
                        }
                    ]
                }]
            })
        });
        assert.equal(response.status, 200);
        assert.equal(observed.options.modelOptions.temperature, 0.2);
        assert.equal(observed.options.modelOptions.max_tokens, 42);
        assert.equal(observed.options.modelOptions.max_output_tokens, 42);
        assert.equal(observed.options.modelOptions.reasoning_effort, 'low');
        assert.deepEqual(observed.options.modelOptions.response_format, { type: 'json_object' });
        assert.ok(observed.messages[0].content[1] instanceof LanguageModelDataPart);
        const body = await response.json();
        assert.equal(body.choices[0].message.content[0].type, 'image_url');
    } finally {
        extension.deactivate();
    }
});

test('parallel mixed transports complete without socket waits', async () => {
    extension.activate({ subscriptions: [] });
    try {
        await waitForServer();
        const requestOptions = { signal: AbortSignal.timeout(5000) };
        const post = (path, payload) => fetch(`http://127.0.0.1:${port}${path}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            ...requestOptions
        });
        const chatJsonRequests = Array.from({ length: 8 }, (_, index) =>
            post('/v1/chat/completions', {
                model: 'gpt-5.4',
                messages: [{ role: 'user', content: `stress-delay chat ${index}` }]
            }).then(async response => {
                assert.equal(response.status, 200);
                const body = await response.json();
                assert.equal(body.choices[0].message.role, 'assistant');
            })
        );
        const chatStreamRequests = Array.from({ length: 8 }, (_, index) =>
            post('/v1/chat/completions', {
                model: 'gpt-5.4',
                stream: true,
                messages: [{ role: 'user', content: `stress-delay stream ${index}` }]
            }).then(async response => {
                assert.equal(response.status, 200);
                assert.match(await response.text(), /data: \[DONE\]/);
            })
        );
        const responseJsonRequests = Array.from({ length: 8 }, (_, index) =>
            post('/v1/responses', {
                model: 'gpt-5.4',
                input: `Responses stress-delay json ${index}`
            }).then(async response => {
                assert.equal(response.status, 200);
                const body = await response.json();
                assert.equal(body.object, 'response');
                return body.id;
            })
        );
        const responseStreamRequests = Array.from({ length: 8 }, (_, index) =>
            post('/responses', {
                model: 'gpt-5.4',
                stream: true,
                input: `Responses stress-delay stream ${index}`
            }).then(async response => {
                assert.equal(response.status, 200);
                const body = await response.text();
                assert.match(body, /response\.completed/);
                assert.match(body, /data: \[DONE\]/);
            })
        );
        const websocketRequests = Array.from({ length: 8 }, (_, index) =>
            new Promise((resolve, reject) => {
                const events = [];
                const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/responses`);
                const timer = setTimeout(() => {
                    socket.terminate();
                    reject(new Error(`WebSocket stress request ${index} timed out`));
                }, 5000);
                socket.on('open', () => socket.send(JSON.stringify({
                    model: 'gpt-5.4',
                    input: `Responses stress-delay websocket ${index}`
                })));
                socket.on('message', data => events.push(JSON.parse(data.toString())));
                socket.on('error', error => {
                    clearTimeout(timer);
                    reject(error);
                });
                socket.on('close', () => {
                    clearTimeout(timer);
                    try {
                        assert.equal(events.at(-1).type, 'response.completed');
                        resolve();
                    } catch (error) {
                        reject(error);
                    }
                });
            })
        );
        const metadataRequests = Array.from({ length: 8 }, () =>
            Promise.all([
                fetch(`http://127.0.0.1:${port}/health`, requestOptions),
                fetch(`http://127.0.0.1:${port}/v1/models`, requestOptions)
            ]).then(([health, models]) => {
                assert.equal(health.status, 200);
                assert.equal(models.status, 200);
            })
        );

        const responseIds = await Promise.all([
            ...chatJsonRequests,
            ...chatStreamRequests,
            ...responseJsonRequests,
            ...responseStreamRequests,
            ...websocketRequests,
            ...metadataRequests
        ]);
        assert.equal(responseIds.filter(Boolean).length, 8);

        await Promise.all(responseIds.filter(Boolean).map(async id => {
            const stored = await fetch(
                `http://127.0.0.1:${port}/v1/responses/${id}`,
                requestOptions
            );
            assert.equal(stored.status, 200);
        }));
    } finally {
        extension.deactivate();
    }
});