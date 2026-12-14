"""Ponto de entrada do programa empacotado (.exe). Equivale a `python -m backend.main`."""
import multiprocessing

from backend.main import principal

if __name__ == "__main__":
    multiprocessing.freeze_support()
    principal()
