{{- define "fuzzypeanut.configDigest" -}}
{{- range .names }}
{{ $.files.Get . | sha256sum }}
{{- end }}
{{- end -}}
