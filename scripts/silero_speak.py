#!/usr/bin/env python3
import os
import sys
import torch
import torchaudio

CACHE_REPO = os.path.expanduser("~/.cache/torch/hub/snakers4_silero-models_master")
VALID_SPEAKERS = {"aidar", "baya", "kseniya", "xenia", "eugene"}


def main():
    if len(sys.argv) < 3:
        print("Usage: silero_speak.py <output.wav> <text> [speaker]", file=sys.stderr)
        sys.exit(2)

    out_path = sys.argv[1]
    text = sys.argv[2]
    speaker = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] in VALID_SPEAKERS else "xenia"

    model, _ = torch.hub.load(
        repo_or_dir=CACHE_REPO,
        source="local",
        model="silero_tts",
        language="ru",
        speaker="v4_ru",
    )
    model.to(torch.device("cpu"))
    audio = model.apply_tts(text=text, speaker=speaker, sample_rate=48000)
    torchaudio.save(out_path, audio.unsqueeze(0), 48000)


if __name__ == "__main__":
    main()
