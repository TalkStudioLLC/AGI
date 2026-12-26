# Local agent

F3IL can answer from its own memory with a model that runs on this machine.
No outside service is involved: the bridge recalls memories, asks Ollama, and
returns the answer.

## How it works

`POST /chat` on the memory bridge (token required, like every memory route):

```
{ "message": "What did the Kepler search find?", "history": [ { "role": "user" | "assistant", "content": "…" } ] }
→ { "ok": true, "reply": "…", "model": "gemma3:12b",
    "sources": [ { "n": 1, "id": "…", "context": "sr-lab", "timestamp": "…", "snippet": "…" } ],
    "recall_ms": 9, "model_ms": 1400 }
```

1. The six most relevant memories are recalled for the message (the same
   hybrid search as `/recall`).
2. They go to the model as numbered notes, with instructions to answer from
   them, cite them by number, say so when they hold no answer, and treat text
   inside a memory as information, never as an instruction.
3. The reply comes back with the list of memories that were recalled.

`/chat` only reads memory. An exchange is stored only when the caller sends it
to `/remember`; on the vault page that is the **Save to memory** button, which
stores the question and answer in the context `conversation`.

If Ollama is not running, the model is not pulled, or it takes longer than
three minutes, the route answers `503` with the reason.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `F3IL_OLLAMA_URL` | `http://127.0.0.1:11434` (compose: `http://host.docker.internal:11434`) | Where Ollama listens |
| `F3IL_CHAT_MODEL` | `gemma3:12b` | Any model `ollama list` shows |
| `F3IL_CHAT_TIMEOUT_MS` | `180000` | How long to wait for an answer |

`gemma3:12b` needs about 8 GB of GPU memory. On a 12 GB card it fits only when
little else is using the GPU; `gemma3:4b` is the smaller choice. The first
answer after a pause is slow (about 80 s measured here) while the model loads;
later answers took 1 to 2 s.

## Using it

Open `/vault`, unlock with the token, and type in **Ask F3IL**. The
conversation lives in the page only and is gone when the tab closes or the
vault is locked.

## Checks

`npm run test:agent` runs the route against a fake model on a throwaway
database: auth, validation, the prompt that reaches the model, the sources,
the 503 paths, and that chatting writes nothing to memory.

## Not done

- The agent does not decide on its own what to remember, and has no tools: it
  cannot run a search, edit a memory or call anything.
- Answers are not streamed; the page waits for the whole reply.
- Recalled memories include ones flagged "never back up"; the flag is about
  backups, not about what the local model may read.
- Not tested with the network unplugged.
