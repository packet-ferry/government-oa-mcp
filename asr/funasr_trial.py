"""Offline, single-file evaluation of the approved Fun-ASR-Nano checkpoint."""
import argparse
import json
import time
from pathlib import Path

import torch
from transformers import AutoModelForSpeechSeq2Seq, AutoProcessor


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("audio", type=Path, nargs="+")
    parser.add_argument("--model-dir", type=Path, required=True)
    args = parser.parse_args()
    audio_files = [item.resolve(strict=True) for item in args.audio]
    model_dir = args.model_dir.resolve(strict=True)
    torch.set_num_threads(4)
    started = time.monotonic()
    options = {"local_files_only": True, "trust_remote_code": False}
    processor = AutoProcessor.from_pretrained(model_dir, **options)
    model = AutoModelForSpeechSeq2Seq.from_pretrained(
        model_dir, dtype=torch.float32, **options
    ).to("cpu").eval()
    loaded = time.monotonic()
    results = []
    for audio in audio_files:
        inputs = processor.apply_transcription_request(
            audio=str(audio),
            language="zh",
            processor_kwargs={
                "return_tensors": "pt",
                "audio_kwargs": {"sampling_rate": 16000},
                "text_kwargs": {"padding": True},
            },
        )
        with torch.inference_mode():
            generated = model.generate(**inputs, max_new_tokens=512, do_sample=False)
        new_tokens = generated[:, inputs.input_ids.shape[1]:]
        text = processor.batch_decode(new_tokens, skip_special_tokens=True)[0].strip()
        results.append(text)
    if not any(results):
        raise RuntimeError("Fun-ASR returned an empty transcript")
    print(json.dumps({
        "text": "\n\n".join(results),
        "load_seconds": round(loaded - started, 2),
        "transcription_seconds": round(time.monotonic() - loaded, 2),
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
