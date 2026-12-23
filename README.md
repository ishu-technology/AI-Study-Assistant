# StudyAI

Upload a PDF, ask questions, make short notes, and practise MCQs. Runs fully on your computer with Ollama.

## Folder layout

```
study-assistant/
  backend/main.py        FastAPI server (all the Python logic)
  frontend/index.html    page structure
  frontend/style.css     look and layout
  frontend/script.js     buttons, tabs, calls to the backend
  requirements.txt
```

## Run it

1. Start Ollama and download the model once:
   ```
   ollama pull qwen2.5:3b
   ```
2. Install packages:
   ```
   pip install -r requirements.txt
   ```
3. Start the server from the `backend` folder:
   ```
   cd backend
   uvicorn main:app --reload
   ```
4. Open http://127.0.0.1:8000 in your browser.

The first PDF upload is slow because the embedding model loads once. After that it's quick.

## API (what the frontend calls)

| Endpoint | What it does |
| --- | --- |
| `POST /api/upload` | Reads the PDF, splits it into chunks, makes embeddings, returns `doc_id` |
| `POST /api/ask` | Finds the best chunk for the question and answers with Ollama |
| `POST /api/notes` | Returns 10 short note points for the chosen page range (`start_page`, `end_page`) |
| `POST /api/mcq` | Returns one MCQ (frontend calls it until it has 5). `source` is `notes` (made from the user's notes) or `pdf` (made from the chosen pages) |

## How the study flow works

1. Upload a PDF.
2. Notes tab: pick a page range (a chapter works best) and generate notes. The notes are taken evenly across the range, not randomly.
3. MCQ tab: choose "My notes" (default) or "PDF pages". The test is built from that source, so a student who only read the notes is only tested on the notes.
