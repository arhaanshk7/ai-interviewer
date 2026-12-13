
import os
import uuid
from io import BytesIO
from pathlib import Path
from datetime import datetime, timedelta, timezone

from dotenv import load_dotenv
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from google import genai
from google.genai import types
from pypdf import PdfReader


# --------------------------------------------------
# 1. Load environment variables
# --------------------------------------------------

# Our .env file is in the parent AI-Resume-Analyzer folder
env_path = Path(__file__).resolve().parent.parent / ".env"
load_dotenv(env_path)


# --------------------------------------------------
# 2. Create FastAPI application
# --------------------------------------------------

app = FastAPI(title="AI Interviewer")


# --------------------------------------------------
# 3. Get Gemini API key
# --------------------------------------------------

GEMINI_API_KEY = os.getenv("GEMINI_API_KEY")

if not GEMINI_API_KEY:
    raise RuntimeError(
        "GEMINI_API_KEY was not found in the .env file."
    )


# --------------------------------------------------
# 4. Create Gemini client
# --------------------------------------------------

client = genai.Client(
    api_key=GEMINI_API_KEY,
    http_options=types.HttpOptions(
        api_version="v1beta"
    )
)


# --------------------------------------------------
# 5. Allow requests from React frontend
# --------------------------------------------------

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:5173",
        "http://127.0.0.1:5173",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# --------------------------------------------------
# 6. Temporary interview session storage
# --------------------------------------------------

interview_sessions = {}

# --------------------------------------------------
# 7. Prepare interview
# --------------------------------------------------

@app.post("/interview/prepare")
async def prepare_interview(
    resume: UploadFile = File(...),
    role: str = Form(...)
):
    # Check that a role was selected
    if not role.strip():
        raise HTTPException(
            status_code=400,
            detail="Please select a role."
        )

    # Check that the uploaded file is a PDF
    if (
        not resume.filename
        or not resume.filename.lower().endswith(".pdf")
    ):
        raise HTTPException(
            status_code=400,
            detail="Please upload a PDF resume."
        )

    # Read the uploaded PDF
    pdf_bytes = await resume.read()

    # Extract text from the PDF
    try:
        reader = PdfReader(BytesIO(pdf_bytes))

        resume_text = "\n".join(
            page.extract_text()
            for page in reader.pages
        ).strip()

    except Exception:
        raise HTTPException(
            status_code=400,
            detail="Could not read the PDF. Please upload a valid PDF."
        )

    # Check whether the PDF contains readable text
    if not resume_text:
        raise HTTPException(
            status_code=400,
            detail="No readable text found in the PDF."
        )

    # Create a unique ID for this interview
    session_id = str(uuid.uuid4())

    # Store interview information temporarily
    interview_sessions[session_id] = {
        "role": role.strip(),
        "resume_text": resume_text,
    }

    # Generate a temporary Gemini credential
    try:
        now = datetime.now(timezone.utc)

        token = client.auth_tokens.create(
            config=types.CreateAuthTokenConfig(
                uses=50,
                expire_time=now + timedelta(minutes=30),
                new_session_expire_time=now + timedelta(minutes=30),
            )
        )

    except Exception as e:
        # Remove the session if token generation fails
        interview_sessions.pop(session_id, None)

        raise HTTPException(
            status_code=500,
            detail=f"Could not create Gemini token: {str(e)}"
        )

    # Send all required information back to React
    return {
        "sessionId": session_id,
        "sessionToken": token.name,
        "role": role.strip(),
    }


# --------------------------------------------------
# 8. Get one prepared interview session
# --------------------------------------------------

@app.get("/interview/{session_id}")
async def get_interview(session_id: str):
    session = interview_sessions.get(session_id)

    if not session:
        raise HTTPException(
            status_code=404,
            detail="Interview session not found."
        )

    return {
        "sessionId": session_id,
        "role": session["role"],
        "resumeText": session["resume_text"],
    }

