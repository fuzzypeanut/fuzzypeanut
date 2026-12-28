# Fixture plugin for the installer's acceptance 1 qualification (PRD 0031 IN-8). Test use only.
FROM python@sha256:8ecf205d1da0963036b80808e1d91b2a92c6eb305ecf9e663b5b4934e33d0f1f
COPY app.py /usr/local/bin/ledger.py
USER 999:999
ENTRYPOINT ["python", "-Bu", "/usr/local/bin/ledger.py"]
