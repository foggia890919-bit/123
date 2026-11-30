FROM python:3.12-slim-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg fonts-noto-cjk espeak-ng && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt && useradd --system --uid 10001 studio && install -d -o studio /data
COPY *.py ./
COPY agent_control ./agent_control
COPY static ./static
USER studio
ENV STUDIO_DATA=/data STUDIO_HOST=0.0.0.0 STUDIO_PORT=8765 PYTHONDONTWRITEBYTECODE=1
EXPOSE 8765
VOLUME ["/data"]
CMD ["python", "server.py"]
