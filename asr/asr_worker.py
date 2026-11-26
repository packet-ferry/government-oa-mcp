"""Offline ASR NDJSON worker. Dependencies and model must be installed beforehand."""
import argparse
import json
import os
import sys

def emit(value):
    print(json.dumps(value, ensure_ascii=False), flush=True)

def decode_mono(filename):
    """Decode with PyAV's stable interface and pass 16 kHz samples to Fun-ASR."""
    import av
    import numpy as np

    resampler = av.AudioResampler(format="s16", layout="mono", rate=16000)
    samples = []
    sample_count = 0
    with av.open(filename, mode="r") as container:
        for frame in container.decode(audio=0):
            frame.pts = None
            for part in resampler.resample(frame):
                sample_count += part.samples
                if sample_count > 4 * 60 * 60 * 16000:
                    raise ValueError("Audio exceeds four hours")
                samples.append(part.to_ndarray().reshape(-1))
        samples.extend(part.to_ndarray().reshape(-1) for part in resampler.resample(None))
    if not samples:
        raise ValueError("No audio samples")
    return np.concatenate(samples).astype(np.float32) / 32768.0

SAMPLE_RATE = 16000
CHUNK_SECONDS = 30
MODEL_ID = "fun-asr-nano-2512"


def transcribe(model, processor, filename):
    import numpy as np
    import torch

    audio = decode_mono(filename)
    chunk_size = SAMPLE_RATE * CHUNK_SECONDS
    segments = []
    for start in range(0, len(audio), chunk_size):
        samples = audio[start:start + chunk_size]
        if not np.any(samples):
            continue
        inputs = processor.apply_transcription_request(
            audio=samples,
            language="zh",
            processor_kwargs={
                "return_tensors": "pt",
                "audio_kwargs": {"sampling_rate": SAMPLE_RATE},
                "text_kwargs": {"padding": True},
            },
        )
        with torch.inference_mode():
            generated = model.generate(**inputs, max_new_tokens=512, do_sample=False)
        tokens = generated[:, inputs.input_ids.shape[1]:]
        text = processor.batch_decode(tokens, skip_special_tokens=True)[0].strip()
        if text and any(character.isalnum() for character in text):
            segments.append({
                "id": f"s{start // chunk_size}",
                "startMs": round(start * 1000 / SAMPLE_RATE),
                "endMs": round((start + len(samples)) * 1000 / SAMPLE_RATE),
                "text": text,
            })
    return {
        "segments": segments,
        "durationS": len(audio) / SAMPLE_RATE,
        # This is coverage of windows with recognized text, not precise speech duration.
        "speechS": sum((s["endMs"] - s["startMs"]) / 1000 for s in segments),
        "model": MODEL_ID,
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--models', required=True)
    args = parser.parse_args()
    os.environ['HF_HUB_OFFLINE'] = '1'
    os.environ['TRANSFORMERS_OFFLINE'] = '1'
    try:
        import torch
        from transformers import AutoModelForSpeechSeq2Seq, AutoProcessor
        torch.set_num_threads(4)
        options = {"local_files_only": True, "trust_remote_code": False}
        processor = AutoProcessor.from_pretrained(args.models, **options)
        model = AutoModelForSpeechSeq2Seq.from_pretrained(
            args.models, dtype=torch.float32, **options
        ).to("cpu").eval()
    except Exception:
        emit({'ready': False, 'error': 'ASR_INIT_FAILED'})
        return 2
    emit({'ready': True, 'engine': MODEL_ID})
    for line in sys.stdin:
        request = {}
        try:
            request = json.loads(line)
            result = transcribe(model, processor, request["path"])
            emit({"id": request["id"], "result": result})
        except Exception:
            emit({'id': request.get('id'), 'error': 'ASR_TRANSCRIBE_FAILED'})
    return 0

if __name__ == '__main__':
    sys.exit(main())
