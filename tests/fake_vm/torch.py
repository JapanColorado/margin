"""Stand-in for torch on the pretend Colab VM (tests/fake_colab.py): a GPU is there."""


class cuda:
    @staticmethod
    def is_available():
        return True
