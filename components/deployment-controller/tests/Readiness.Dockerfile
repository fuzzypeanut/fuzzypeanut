# Synthetic app for live deployment tests only.
FROM python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
COPY readiness_fixture.py /usr/local/bin/readiness_fixture.py
USER 999:999
ENTRYPOINT ["python","-Bu","/usr/local/bin/readiness_fixture.py"]
