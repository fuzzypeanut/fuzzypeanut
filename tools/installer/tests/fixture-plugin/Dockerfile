# Fixture plugin for the installer's acceptance 1 qualification (PRD 0031 IN-8). Test use only.
FROM python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
COPY app.py /usr/local/bin/ledger.py
USER 999:999
ENTRYPOINT ["python", "-Bu", "/usr/local/bin/ledger.py"]
