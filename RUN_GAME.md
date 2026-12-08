# Run the game

After cloning the repository, open a terminal in its root folder. On Windows, use a WSL terminal. Install Node.js with npm, then run `npm ci` once to install the game's dependencies.

## Read and Complete

```bash
npm start
```

Open [localhost:3000](http://localhost:3000) and choose **Read and Complete** in the lobby.

## Picture Description (AI)

Set up Ollama on the machine that runs the game server. On Windows, install it inside the same WSL distribution. Other players only need a browser.

1. Install Ollama once. For Linux and WSL, use the official installer. [Ollama installation guide](https://docs.ollama.com/linux)

   ```bash
   curl -fsSL https://ollama.com/install.sh | sh
   ```
You may need to install Zstandard for data decompression first:
   ```bash
   sudo apt-get install zstd
   ```

2. Check that Ollama is running with `ollama list`. If it reports a connection error, run `ollama serve` in a separate terminal and leave it open while you play.

3. Download the grading model once.

   ```bash
   ollama pull qwen3:4b
   ```

4. From the repository root, run `npm start`. Open [localhost:3000](http://localhost:3000) and choose **Picture Description** in the lobby.

### Grading timeouts

The game sends one grading request at a time. Each request gets up to 240 seconds, including any time Ollama needs to load the model. If the server logs that the model exceeded its grading deadline, restart the game server with a longer limit:

```bash
OLLAMA_GRADING_TIMEOUT_MS=300000 npm start
```
