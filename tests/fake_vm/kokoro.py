"""Stand-in for Kokoro on the pretend Colab VM: 0.3 s of quiet, then each word is 0.1 s of sound and
0.05 s of quiet.
A file named `hold` in $FAKE_COLAB_ROOT pauses it;
`fail` makes it raise."""

import os
import time

import numpy as np

RATE = 24000


class _Tensor:
    def __init__(self, a):
        self.a = a

    def detach(self):
        return self

    def cpu(self):
        return self

    def numpy(self):
        return self.a


class _Token:
    def __init__(self, text, start, end):
        self.text, self.start_ts, self.end_ts = text, start, end


class _Result:
    def __init__(self, audio, tokens):
        self.audio, self.tokens = _Tensor(audio), tokens


class KPipeline:
    def __init__(self, lang_code, repo_id=None, device=None):
        self.lang = lang_code

    def __call__(self, text, voice=None, speed=1.0, split_pattern=None):
        vm = os.environ.get("FAKE_COLAB_ROOT", ".")
        while os.path.exists(os.path.join(vm, "hold")):
            time.sleep(0.02)
        if os.path.exists(os.path.join(vm, "fail")):
            raise RuntimeError("CUDA out of memory")
        parts, tokens, t = [np.zeros(int(RATE * 0.3), np.float32)], [], 0.3
        for w in text.split():
            parts += [np.full(int(RATE * 0.1), 0.3, np.float32), np.zeros(int(RATE * 0.05), np.float32)]
            tokens.append(_Token(w.strip(".,;:!?"), t, t + 0.1))
            t += 0.15
        yield _Result(np.concatenate(parts), tokens)
