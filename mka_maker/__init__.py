"""mka_maker -- pack ordinary audio files into Jammy Band `.mka` packages.

The one function worth importing is `to_mka`; everything else is about
deciding what to give it.
"""

from .discover import find_jobs, job_for, output_name
from .mka import (
    DEFAULT_QUALITY,
    QUALITIES,
    Job,
    PackageError,
    SongMeta,
    convert,
    to_mka,
)

__version__ = "0.2.0"

__all__ = [
    "to_mka", "convert", "Job", "SongMeta", "PackageError",
    "QUALITIES", "DEFAULT_QUALITY",
    "find_jobs", "job_for", "output_name", "__version__",
]
