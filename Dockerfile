# One file, three builds, chosen by where PyTorch comes from:
#   CPU           docker build -t mka-maker .
#   NVIDIA        docker build -t mka-maker:cuda --build-arg TORCH=cu130 .
#   NVIDIA, older docker build -t mka-maker:cuda --build-arg TORCH=cu126 .
#   AMD           docker build -t mka-maker:rocm --build-arg TORCH=rocm7.2 .
FROM python:3.12-slim
ARG TORCH=cpu
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir "torch==2.14.1" --index-url https://download.pytorch.org/whl/${TORCH}
WORKDIR /app
COPY pyproject.toml README.md LICENSE ./
COPY mka_maker ./mka_maker
RUN pip install --no-cache-dir ".[split]"
# The model is fetched on first use and kept in this volume.
ENV TORCH_HOME=/models HF_HOME=/models PYTHONUNBUFFERED=1
RUN useradd --create-home maker && mkdir /models && chown maker /models
USER maker
VOLUME /models
EXPOSE 8420
CMD ["mka-maker", "--host", "0.0.0.0", "--no-browser"]
