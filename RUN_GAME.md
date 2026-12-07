# Run the game in WSL

**Terminal 1**

```bash
OLLAMA_HOST=127.0.0.1:11434 OLLAMA_MODELS=/tmp/prep2c2-ollama/models \
  /tmp/prep2c2-ollama-runtime/verified/bin/ollama serve
```

**Terminal 2**

```bash
cd /home/x/Prep2C2
npm start
```

Open [localhost:3000](http://localhost:3000).

With a regular Ollama install, use `ollama serve` and run `ollama pull qwen3:4b` once.
