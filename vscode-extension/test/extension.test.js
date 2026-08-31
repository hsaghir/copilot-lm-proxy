const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const test = require('node:test');

const port = 20000 + (process.pid % 20000);
let observed;
let sendCount = 0;
let cancelCount = 0;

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
    LanguageModelChatToolMode: { Auto: 1, Required: 2 },
    StatusBarAlignment: { Right: 1 },
    ThemeColor: class {},
    commands: { registerCommand: () => ({ dispose() {} }) },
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
                const failStream = JSON.stringify(messages).includes('Break stream');
                return {
                    stream: (async function* () {
                        await new Promise(resolve => setImmediate(resolve));
                        if (token.isCancellationRequested) { return; }
                        if (failStream) {
                            yield new LanguageModelTextPart('partial');
                            throw new Error('simulated stream failure');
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
        createStatusBarItem: () => ({ show() {} }),
        showErrorMessage: async () => undefined,
        showInformationMessage: async () => undefined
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