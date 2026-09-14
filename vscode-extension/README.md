# Copilot Proxy VS Code Extension

Exposes GitHub Copilot's LLM API via a local HTTP server.

## Installation

```bash
npm install
npm run compile
npx @vscode/vsce package -o copilot-lm-proxy.vsix
code --install-extension copilot-lm-proxy.vsix
```

## Usage

The extension auto-starts when VS Code loads. Server runs on `http://127.0.0.1:19823`.

The server exposes OpenAI-compatible Chat Completions and Responses APIs. Responses
requests are available at `/responses` and `/v1/responses` over HTTP or WebSocket.
WebSocket clients send one JSON Responses request per connection and receive JSON
Responses events until `response.completed`, after which the proxy closes the socket.
`previous_response_id` continuations are kept in memory for 30 minutes, with up to
128 recent responses retained.

The Responses adapter also supports in-memory `GET`, `DELETE`, `input_items`, and
`cancel` operations for `/responses/{id}`. Generation controls, structured-output
hints, and multimodal data parts are passed through the VS Code provider API when
that provider supports them. Usage, logprobs, and native reasoning metadata are
not available through the public VS Code API and are not fabricated.

HTTP uploads are limited to 32 MiB. Incomplete request bodies time out after 30
seconds; request headers time out after 15 seconds, and idle keep-alive sockets
are closed after 5 seconds.

### Commands

- `Copilot Proxy: Start Server` - Start the proxy server
- `Copilot Proxy: Stop Server` - Stop the proxy server
- `Copilot Proxy: Show Proxy Surface` - Show the HTTP and WebSocket endpoints
