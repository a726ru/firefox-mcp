#!/usr/bin/env python3
import json
import os
import sys
import torch
import torchaudio

CACHE_REPO = os.path.expanduser("~/.cache/torch/hub/snakers4_silero-models_master")
VALID_SPEAKERS = {"aidar", "baya", "kseniya", "xenia", "eugene"}


def load_model():
    model, _ = torch.hub.load(
        repo_or_dir=CACHE_REPO,
        source="local",
        model="silero_tts",
        language="ru",
        speaker="v4_ru",
    )
    model.to(torch.device("cpu"))
    return model


def synth(model, out_path: str, text: str, speaker: str):
    spk = speaker if speaker in VALID_SPEAKERS else "xenia"
    audio = model.apply_tts(text=text, speaker=spk, sample_rate=48000)
    torchaudio.save(out_path, audio.unsqueeze(0), 48000)


def run_worker():
    model = load_model()
    print(json.dumps({"ready": True}), flush=True)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            synth(model, req["out"], req["text"], req.get("speaker", "xenia"))
            print(json.dumps({"id": req_id, "ok": True}), flush=True)
        except Exception as exc:
            print(json.dumps({"id": req_id, "ok": False, "error": str(exc)}), flush=True)


def main():
    if len(sys.argv) >= 2 and sys.argv[1] == "--worker":
        run_worker()
        return

    if len(sys.argv) < 3:
        print("Usage: silero_speak.py <output.wav> <text> [speaker] | --worker", file=sys.stderr)
        sys.exit(2)

    out_path = sys.argv[1]
    text = sys.argv[2]
    speaker = sys.argv[3] if len(sys.argv) > 3 else "xenia"
    model = load_model()
    synth(model, out_path, text, speaker)


if __name__ == "__main__":
    main()
