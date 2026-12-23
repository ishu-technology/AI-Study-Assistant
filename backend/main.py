import io
import random
import re
import uuid
from pathlib import Path
from typing import List, Optional

import ollama
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from pypdf import PdfReader
from langchain_text_splitters import RecursiveCharacterTextSplitter

# ---------------------------------------------------------------
# Basic setup
# ---------------------------------------------------------------
app = FastAPI()  # this is our web server

MODEL_NAME = "qwen2.5:3b"  # the Ollama model used for everything

# Uploaded PDFs are kept here (in memory) while the server runs.
# Key = doc_id, value = a dictionary with the PDF's chunks, page numbers, etc.
DOCS = {}

_embedding_model = None  # loaded only once, the first time we need it


def load_embedding_model():
    """Load the sentence-transformers model once and reuse it."""
    global _embedding_model
    if _embedding_model is None:
        from sentence_transformers import SentenceTransformer  # lazy import (slow)
        _embedding_model = SentenceTransformer("all-MiniLM-L6-v2")
    return _embedding_model


def chat(prompt, options=None):
    """Send a prompt to Ollama and return the reply text.
    If Ollama is not running, send a clear error to the frontend."""
    try:
        response = ollama.chat(
            model=MODEL_NAME,
            messages=[{"role": "user", "content": prompt}],
            options=options or {},
        )
    except Exception:
        raise HTTPException(
            status_code=503,
            detail=f"Couldn't reach Ollama. Start it and run: ollama pull {MODEL_NAME}",
        )
    return response["message"]["content"]


def get_doc(doc_id):
    """Find the uploaded PDF by its id, or give a 404 error."""
    doc = DOCS.get(doc_id)
    if doc is None:
        raise HTTPException(status_code=404, detail="Upload a PDF first.")
    return doc


def chunks_in_range(doc, start_page, end_page):
    """Return only the chunks that sit on pages start_page..end_page."""
    if end_page is None:
        end_page = doc["pages"]
    if start_page < 1 or end_page > doc["pages"] or start_page > end_page:
        raise HTTPException(
            status_code=400,
            detail=f"Choose pages between 1 and {doc['pages']}.",
        )
    picked = [
        chunk
        for chunk, page in zip(doc["chunks"], doc["chunk_pages"])
        if start_page <= page <= end_page
    ]
    if not picked:
        raise HTTPException(status_code=400, detail="No text found on those pages.")
    return picked


def spread_sample(items, count):
    """Pick `count` items spread evenly from start to end (not random),
    so the notes cover the whole page range."""
    if len(items) <= count:
        return items
    step = len(items) / count
    return [items[int(i * step)] for i in range(count)]


# ---------------------------------------------------------------
# MCQ helpers
# ---------------------------------------------------------------
def is_valid_mcq(text):
    if "<" in text or ">" in text:
        return False
    question_line = re.search(r"^Q\d+\.\s*(.+)$", text, re.MULTILINE)
    if not question_line or not question_line.group(1).strip().endswith("?"):
        return False

    options = re.findall(r"^\s*([A-D])\)\s*(.+)$", text, re.MULTILINE)
    if len(options) != 4:
        return False
    if len({opt[1].strip().lower() for opt in options}) != 4:
        return False
    if not re.search(r"Correct Answer:\s*[A-D]", text):
        return False
    return True


def parse_mcq(text):
    """Turn the AI's plain text into a dictionary the frontend can show."""
    question = re.search(r"^Q\d+\.\s*(.+)$", text, re.MULTILINE).group(1).strip()
    options = {
        letter: option.strip()
        for letter, option in re.findall(r"^\s*([A-D])\)\s*(.+)$", text, re.MULTILINE)
    }
    answer = re.search(r"Correct Answer:\s*([A-D])", text).group(1)
    return {"question": question, "options": options, "answer": answer}


def generate_one_mcq(piece, number):
    prompt = f"""Read the text below.

Text:
{piece}

Task: Write ONE multiple choice question based only on the text above.
Each option must be short (under 15 words). No two options may mean the same thing. Do not write questions with the words NOT, EXCEPT, or "which of the following" and they should be different from the others.
Only one option is correct. The correct answer can be A, B, C or D.

Use exactly this format. Here is an example about a different topic:

Q{number}. Which planet is closest to the Sun?
A) Venus
B) Mercury
C) Earth
D) Mars
Correct Answer: B

Now write your question about the text above. Do not use angle brackets.
Write it now:
"""
    for attempt in range(3):
        # Temperature goes up a little on every retry (0.1, 0.4, 0.7).
        # With the same low value the model repeats the same wrong answer.
        mcq = chat(
            prompt,
            options={
                "temperature": 0.1 + 0.3 * attempt,
                "num_predict": 400,
                "num_ctx": 2048,
            },
        ).strip()
        if is_valid_mcq(mcq):
            return parse_mcq(mcq)
    return None


# ---------------------------------------------------------------
# Request shapes (what the frontend sends us)
# ---------------------------------------------------------------
class AskRequest(BaseModel):
    doc_id: str
    question: str


class RangeRequest(BaseModel):
    doc_id: str
    start_page: int = 1
    end_page: Optional[int] = None  # None means "till the last page"


class McqRequest(RangeRequest):
    number: int = 1               # which question number this is
    source: str = "notes"         # "notes" or "pdf"
    notes: List[str] = []         # the user's notes (used when source is "notes")


# ---------------------------------------------------------------
# API endpoints (the frontend calls these)
# ---------------------------------------------------------------
@app.post("/api/upload")
def upload(file: UploadFile = File(...)):
    if not (file.filename or "").lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="Only PDF files are allowed.")

    try:
        reader = PdfReader(io.BytesIO(file.file.read()))
    except Exception:
        raise HTTPException(status_code=400, detail="Couldn't read this PDF.")

    splitter = RecursiveCharacterTextSplitter(chunk_size=500, chunk_overlap=100)

    # Split page by page, and remember which page every chunk came from.
    chunks = []
    chunk_pages = []
    for page_number, page in enumerate(reader.pages, start=1):
        page_text = page.extract_text() or ""
        for piece in splitter.split_text(page_text):
            chunks.append(piece)
            chunk_pages.append(page_number)

    if not chunks:
        raise HTTPException(
            status_code=400,
            detail="No text found in this PDF. Scanned PDFs aren't supported yet.",
        )

    embeddings = load_embedding_model().encode(chunks)

    doc_id = uuid.uuid4().hex
    DOCS[doc_id] = {
        "name": file.filename,
        "pages": len(reader.pages),
        "chunks": chunks,
        "chunk_pages": chunk_pages,
        "embeddings": embeddings,
    }
    return {"doc_id": doc_id, "name": file.filename, "pages": len(reader.pages)}


@app.post("/api/ask")
def ask(req: AskRequest):
    doc = get_doc(req.doc_id)
    question = req.question.strip()
    if not question:
        raise HTTPException(status_code=400, detail="Type a question first.")

    from sklearn.metrics.pairwise import cosine_similarity  # lazy import

    question_embedding = load_embedding_model().encode(question)
    similarities = cosine_similarity([question_embedding], doc["embeddings"])
    context = doc["chunks"][similarities.argmax()]  # most similar chunk

    prompt = f"""
    You are an AI Study Assistant.
    Answer the user's question ONLY using the information below.

    Context:
    {context}

    Question:
    {question}

    Give a simple answer.
    """
    return {"answer": chat(prompt)}


@app.post("/api/notes")
def notes(req: RangeRequest):
    doc = get_doc(req.doc_id)
    page_chunks = chunks_in_range(doc, req.start_page, req.end_page)
    notes_context = "\n\n".join(spread_sample(page_chunks, 8))

    notes_prompt = f"""Read the text below.

Text:
{notes_context}

Task: Write short exam notes from the text above.
- Write exactly 10 bullet points.
- Start each bullet point with "- ".
- Each point must be one short sentence in simple words.
- Use only facts from the text.
- Do NOT repeat these instructions. Do NOT copy the text. Do NOT write headings.
- Stop after the 10th bullet point.
- If you are not sure about a fact, leave it out.

Notes:
"""
    raw = chat(
        notes_prompt,
        options={
            "temperature": 0.3,
            "num_predict": 500,
            "num_ctx": 4096,
            "repeat_penalty": 1.2,
        },
    )

    seen = set()
    clean = []
    for line in raw.split("\n"):
        line = line.strip()
        if not line.startswith(("-", "*", "•")):
            continue
        if "task:" in line.lower() or "exam notes" in line.lower():
            continue
        if line.lower() in seen:
            continue
        seen.add(line.lower())
        clean.append(line.lstrip("-*• ").strip())  # remove the bullet symbol

    return {"notes": clean[:10]}


@app.post("/api/mcq")
def mcq(req: McqRequest):
    """Makes ONE question per call. The frontend calls this several times
    until it has 5 good questions, so the page never freezes."""
    doc = get_doc(req.doc_id)

    if req.source == "notes":
        points = [n.strip() for n in req.notes if n.strip()]
        if not points:
            raise HTTPException(status_code=400, detail="Generate notes first.")
        piece = "\n".join(random.sample(points, min(3, len(points))))
    else:
        page_chunks = chunks_in_range(doc, req.start_page, req.end_page)
        piece = "\n\n".join(random.sample(page_chunks, min(2, len(page_chunks))))

    return {"mcq": generate_one_mcq(piece, req.number)}


# ---------------------------------------------------------------
# Serve the frontend folder (must stay at the very end)
# ---------------------------------------------------------------
FRONTEND_DIR = Path(__file__).resolve().parent.parent / "frontend"
app.mount("/", StaticFiles(directory=FRONTEND_DIR, html=True), name="frontend")
