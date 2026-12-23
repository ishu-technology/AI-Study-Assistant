// ---------------------------------------------------------------
// Grab the elements we need from the page
// ---------------------------------------------------------------
const $ = (id) => document.getElementById(id);

const fileInput = $("fileInput");
const dropzone = $("dropzone");
const pdfFrame = $("pdfFrame");
const uploadStatus = $("uploadStatus");
const askHint = $("askHint"); // kept here because it leaves the page after the first question

let docId = null;         // id of the uploaded PDF (given by the backend)
let pdfUrl = null;        // temporary browser URL to show the PDF on the left
let totalPages = 0;       // number of pages in the PDF
let activePane = "ask";   // which tab is open
let currentNotes = [];    // last generated notes (used for copy, download and MCQ)
let notesLabel = "";      // for example "pages 10 to 25", shown with the notes
let mcqSource = "notes";  // "notes" or "pdf"

// ---------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------
// Send JSON to the backend and return JSON back.
async function api(path, body) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || "Something went wrong. Try again.");
  return data;
}

// Make a new element with a class and text (textContent is safe from HTML injection).
function make(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const MCQ_HINT = "Practice questions appear here. AI-generated, so verify answers with your notes.";

// ---------------------------------------------------------------
// Page range (used by Notes, and by MCQ when the source is "PDF pages")
// ---------------------------------------------------------------
// Reads the two page boxes. Returns {start_page, end_page} or null (and shows an error).
function getRange(errorBox) {
  const start = parseInt($("pageStart").value, 10);
  const end = parseInt($("pageEnd").value, 10);
  if (!start || !end || start < 1 || end > totalPages || start > end) {
    errorBox.textContent = `Enter pages between 1 and ${totalPages}, with the first page before the last.`;
    return null;
  }
  errorBox.textContent = "";
  return { start_page: start, end_page: end };
}

function rangeText(range) {
  return range.start_page === range.end_page
    ? `page ${range.start_page}`
    : `pages ${range.start_page} to ${range.end_page}`;
}

// The page boxes are only useful on the Notes tab, and on the MCQ tab when
// the questions come from the PDF.
function syncRangeBar() {
  const needed = activePane === "notes" || (activePane === "mcq" && mcqSource === "pdf");
  $("rangeBar").hidden = !(docId && needed);
}

// ---------------------------------------------------------------
// Tabs: Ask / Notes / MCQ
// ---------------------------------------------------------------
function showPane(name) {
  activePane = name;
  document.querySelectorAll(".tab").forEach((tab) => {
    const active = tab.dataset.pane === name;
    tab.classList.toggle("active", active);
    tab.setAttribute("aria-selected", active);
  });
  ["ask", "notes", "mcq"].forEach((p) => {
    $("pane-" + p).hidden = !(docId && p === name);
  });
  syncRangeBar();
  updateMcqNote();
}

document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => showPane(tab.dataset.pane));
});

// ---------------------------------------------------------------
// Upload (button, choose button, or drag and drop)
// ---------------------------------------------------------------
$("uploadBtn").addEventListener("click", () => fileInput.click());
$("chooseBtn").addEventListener("click", () => fileInput.click());
fileInput.addEventListener("change", () => {
  if (fileInput.files[0]) uploadPdf(fileInput.files[0]);
  fileInput.value = ""; // so the same file can be chosen again
});

["dragenter", "dragover"].forEach((evt) =>
  $("viewer").addEventListener(evt, (e) => {
    e.preventDefault();
    dropzone.classList.add("drag");
  })
);
["dragleave", "drop"].forEach((evt) =>
  $("viewer").addEventListener(evt, (e) => {
    e.preventDefault();
    dropzone.classList.remove("drag");
  })
);
$("viewer").addEventListener("drop", (e) => {
  const file = e.dataTransfer.files[0];
  if (file) uploadPdf(file);
});

function setUploadStatus(message, isError) {
  uploadStatus.textContent = message;
  uploadStatus.classList.toggle("err", Boolean(isError));
}

async function uploadPdf(file) {
  if (!file.name.toLowerCase().endsWith(".pdf")) {
    setUploadStatus("Choose a PDF file.", true);
    return;
  }

  setUploadStatus("Reading your PDF… the first upload can take a minute.");
  $("uploadBtn").disabled = true;

  try {
    const form = new FormData();
    form.append("file", file);
    const res = await fetch("/api/upload", { method: "POST", body: form });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || "Upload failed. Try again.");

    docId = data.doc_id;
    totalPages = data.pages;

    // Show the PDF on the left using a temporary local URL.
    if (pdfUrl) URL.revokeObjectURL(pdfUrl);
    pdfUrl = URL.createObjectURL(file);
    pdfFrame.src = pdfUrl;
    pdfFrame.hidden = false;
    dropzone.hidden = true;

    // Top bar chip
    $("fileName").textContent = data.name;
    $("fileChip").hidden = false;

    // Page boxes: start with the whole PDF
    $("pageStart").max = totalPages;
    $("pageEnd").max = totalPages;
    $("pageStart").value = 1;
    $("pageEnd").value = totalPages;
    $("pageTotal").textContent = `of ${totalPages}`;

    resetPanels();
    $("locked").hidden = true;
    showPane("ask");
    setUploadStatus("");
  } catch (err) {
    setUploadStatus(err.message, true);
  } finally {
    $("uploadBtn").disabled = false;
  }
}

// Clear old answers, notes and quiz when a new PDF is uploaded.
function resetPanels() {
  $("messages").replaceChildren(askHint);
  $("notesOut").replaceChildren(make("p", "hint", "Short exam notes appear here."));
  $("mcqOut").replaceChildren(make("p", "hint", MCQ_HINT));
  $("notesError").textContent = "";
  $("mcqError").textContent = "";
  $("score").textContent = "";
  currentNotes = [];
  notesLabel = "";
  mcqMade = 0;
  mcqSeen = new Set();
  canTopUp = false;
  setMcqBtnLabel();
}

// ---------------------------------------------------------------
// Ask
// ---------------------------------------------------------------
$("askForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("questionInput");
  const question = input.value.trim();
  if (!question) return;

  const box = $("messages");
  askHint.remove();
  box.append(make("div", "bubble user", question));
  const waiting = make("div", "bubble ai wait", "Thinking…");
  box.append(waiting);
  box.scrollTop = box.scrollHeight;
  input.value = "";

  try {
    const data = await api("/api/ask", { doc_id: docId, question });
    waiting.className = "bubble ai";
    waiting.textContent = data.answer;
  } catch (err) {
    waiting.className = "bubble err";
    waiting.textContent = err.message;
  }
  box.scrollTop = box.scrollHeight;
});

// ---------------------------------------------------------------
// Notes
// ---------------------------------------------------------------
$("notesBtn").addEventListener("click", async () => {
  const btn = $("notesBtn");
  const range = getRange($("notesError"));
  if (!range) return;

  btn.disabled = true;
  btn.textContent = "Generating…";

  try {
    const data = await api("/api/notes", { doc_id: docId, ...range });
    currentNotes = data.notes;
    notesLabel = rangeText(range);
    canTopUp = false; // new notes mean the next test starts fresh
    setMcqBtnLabel();

    const list = make("ul", "notes-list");
    currentNotes.forEach((point) => list.append(make("li", "", point)));
    $("notesOut").replaceChildren(make("p", "notes-title", `Short notes (${notesLabel})`), list);
    updateMcqNote();
  } catch (err) {
    $("notesError").textContent = err.message;
  } finally {
    btn.disabled = false;
    btn.innerHTML = '<i class="ti ti-sparkles" aria-hidden="true"></i> Generate notes';
  }
});

$("copyBtn").addEventListener("click", async () => {
  if (!currentNotes.length) {
    $("notesError").textContent = "Generate notes first.";
    return;
  }
  try {
    await navigator.clipboard.writeText(currentNotes.map((n) => "- " + n).join("\n"));
    $("notesError").textContent = "";
  } catch {
    $("notesError").textContent = "Couldn't copy. Select the text and copy it manually.";
  }
});

$("downloadBtn").addEventListener("click", () => {
  if (!currentNotes.length) {
    $("notesError").textContent = "Generate notes first.";
    return;
  }
  const text = currentNotes.map((n) => "- " + n).join("\n");
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  link.download = "notes.txt";
  link.click();
  URL.revokeObjectURL(link.href);
});

// ---------------------------------------------------------------
// MCQ test
// ---------------------------------------------------------------
let answered = 0;
let correct = 0;
let mcqMade = 0;          // how many questions are on screen
let mcqSeen = new Set();  // questions we already have (to skip repeats)
let canTopUp = false;     // true when the last run made fewer than 5 questions

function updateScore() {
  $("score").textContent = answered ? `Score ${correct} / ${answered}` : "";
}

// The small line under "Questions from" that says exactly where questions come from.
function updateMcqNote() {
  const note = $("mcqSourceNote");
  if (mcqSource === "notes") {
    note.textContent = currentNotes.length
      ? `Questions come from your notes (${notesLabel}).`
      : "Generate notes in the Notes tab first. The test is made from them.";
  } else {
    const start = parseInt($("pageStart").value, 10);
    const end = parseInt($("pageEnd").value, 10);
    note.textContent =
      start && end ? `Questions come from the PDF, ${rangeText({ start_page: start, end_page: end })}.` : "";
  }
}

document.querySelectorAll(".seg-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    mcqSource = btn.dataset.source;
    document.querySelectorAll(".seg-btn").forEach((b) => {
      const on = b === btn;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", on);
    });
    $("mcqError").textContent = "";
    canTopUp = false; // a different source means a fresh test
    setMcqBtnLabel();
    syncRangeBar();
    updateMcqNote();
  });
});

["pageStart", "pageEnd"].forEach((id) => $(id).addEventListener("input", updateMcqNote));

function renderQuestion(mcq, number) {
  const card = make("div", "q-card");
  card.append(make("p", "q-text", `Q${number}. ${mcq.question}`));

  const buttons = [];
  Object.entries(mcq.options).forEach(([letter, text]) => {
    const btn = make("button", "opt");
    btn.type = "button";
    btn.dataset.letter = letter;
    btn.append(make("span", "letter", letter), make("span", "", text));
    btn.addEventListener("click", () => {
      buttons.forEach((b) => (b.disabled = true));
      answered += 1;
      if (letter === mcq.answer) {
        btn.classList.add("right");
        correct += 1;
      } else {
        btn.classList.add("wrong");
        buttons.find((b) => b.dataset.letter === mcq.answer).classList.add("right");
      }
      updateScore();
    });
    buttons.push(btn);
    card.append(btn);
  });
  return card;
}

$("mcqBtn").addEventListener("click", async () => {
  const btn = $("mcqBtn");
  const out = $("mcqOut");
  const errorBox = $("mcqError");
  errorBox.textContent = "";

  // Work out where the questions come from
  const body = { doc_id: docId, source: mcqSource };
  if (mcqSource === "notes") {
    if (!currentNotes.length) {
      errorBox.textContent = "Generate notes in the Notes tab first, or switch to PDF pages.";
      return;
    }
    body.notes = currentNotes;
  } else {
    const range = getRange(errorBox);
    if (!range) return;
    Object.assign(body, range);
  }

  // "Generate more" keeps the questions and score we already have.
  // A normal click starts a fresh test.
  if (!canTopUp) {
    out.replaceChildren();
    mcqMade = 0;
    mcqSeen = new Set();
    answered = 0;
    correct = 0;
    updateScore();
  }
  btn.disabled = true;

  const wanted = 5;
  const maxTries = 10;

  try {
    for (let tries = 1; tries <= maxTries && mcqMade < wanted; tries++) {
      btn.textContent = `Generating ${mcqMade + 1} of ${wanted}…`;
      const data = await api("/api/mcq", { ...body, number: mcqMade + 1 });
      if (!data.mcq) continue;

      const key = data.mcq.question.toLowerCase().replace(/\W+/g, " ").trim();
      if (mcqSeen.has(key)) continue; // same question again, try once more
      mcqSeen.add(key);

      mcqMade += 1;
      out.append(renderQuestion(data.mcq, mcqMade));
    }
    canTopUp = mcqMade < wanted;
    if (canTopUp) {
      errorBox.textContent = `Made ${mcqMade} of ${wanted} questions. Click "Generate more" to add the rest.`;
    }
  } catch (err) {
    canTopUp = mcqMade > 0 && mcqMade < wanted;
    errorBox.textContent = err.message;
  } finally {
    btn.disabled = false;
    setMcqBtnLabel();
  }
});

function setMcqBtnLabel() {
  const label = canTopUp ? "Generate more" : "Generate MCQs";
  $("mcqBtn").innerHTML = `<i class="ti ti-sparkles" aria-hidden="true"></i> ${label}`;
}

updateMcqNote();
