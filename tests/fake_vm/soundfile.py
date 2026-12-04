"""Stand-in for soundfile on the pretend Colab VM: writes the samples' length, not Opus."""

import numpy as np


def write(path, data, rate, format=None, subtype=None, compression_level=None):
    with open(path, "wb") as f:
        f.write(b"OggS" + str(len(np.asarray(data))).encode())
