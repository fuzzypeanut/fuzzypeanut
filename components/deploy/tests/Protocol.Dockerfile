FROM python@sha256:326df678c20c78d465db501563f3492d17c42a4afe33a1f2bf5406a1d56b0e86
COPY wheels/ /wheels/
COPY protocol.requirements protocols.py /test/
RUN python -m pip install --disable-pip-version-check --no-cache-dir --no-index --find-links=/wheels --require-hashes -r /test/protocol.requirements
USER 999:999
ENTRYPOINT ["python", "-B", "/test/protocols.py"]
