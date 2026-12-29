{{- /* A platform image: the digest reference platformImages names for it (a published release), else <imagePrefix><name>:<tag>. */ -}}
{{- define "fp.image" -}}
{{- with index .root.Values.platformImages .name }}{{ . }}{{ else }}{{ .root.Values.imagePrefix }}{{ .name }}:{{ required "Set tag to the installed release" .root.Values.tag }}{{ end }}
{{- end }}
{{- define "fp.labels" -}}app.kubernetes.io/name: {{ . }}
app.kubernetes.io/part-of: fuzzypeanut{{- end }}
{{- /* The installation that owns every object the release, the installer and the controller create. */ -}}
{{- define "fp.installation" -}}{{ required "Set installation to the installation identifier" .Values.installation }}{{- end }}
{{- define "fp.podSecurity" -}}
securityContext:
  runAsNonRoot: true
  runAsUser: 999
  runAsGroup: 999
  fsGroup: 999
  seccompProfile: {type: RuntimeDefault}
{{- end }}
{{- define "fp.containerSecurity" -}}
securityContext:
  allowPrivilegeEscalation: false
  readOnlyRootFilesystem: true
  capabilities: {drop: [ALL]}
{{- end }}
{{- define "fp.runtime" -}}
- name: runtime
  secret: {secretName: {{ . }}-runtime, defaultMode: 0440}
- name: tmp
  emptyDir: {medium: Memory, sizeLimit: 16Mi}
{{- end }}
{{- define "fp.mounts" -}}
- {name: runtime, mountPath: /run/fp, readOnly: true}
- {name: tmp, mountPath: /tmp}
{{- end }}
{{- define "fp.service" -}}
apiVersion: v1
kind: Service
metadata:
  name: {{ .name }}
  labels: {{- include "fp.labels" .name | nindent 4 }}
spec:
  type: {{ .type | default "ClusterIP" }}
  selector: {app.kubernetes.io/name: {{ .name }}}
  ports:
    - {name: {{ .portName | default "https" }}, port: {{ .port | default 8443 }}, targetPort: {{ .targetPort | default 8443 }}}
{{- end }}
{{- /* One platform service: dict root, name, image, secret, args, env (map), component, serviceAccount, packages,
    packagesWritable, localSources, port. */ -}}
{{- define "fp.deployment" -}}
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ .name }}
  labels: {{- include "fp.labels" .name | nindent 4 }}
spec:
  replicas: 1
  strategy: {type: Recreate}
  selector:
    matchLabels: {app.kubernetes.io/name: {{ .name }}}
  template:
    metadata:
      labels:
        {{- include "fp.labels" .name | nindent 8 }}
        {{- with .component }}
        fuzzypeanut.io/component: {{ . }}
        {{- end }}
    spec:
      {{- if .serviceAccount }}
      serviceAccountName: {{ .serviceAccount }}
      automountServiceAccountToken: true
      {{- else }}
      automountServiceAccountToken: false
      {{- end }}
      {{- include "fp.podSecurity" . | nindent 6 }}
      {{- /* In-cluster names such as name.namespace.svc.cluster.local resolve before the node's search domains: with
           the default ndots 5 an offline upstream fails those search candidates and musl gives up (R-10). */}}
      dnsConfig: {options: [{name: ndots, value: "4"}]}
      containers:
        - name: {{ .name }}
          image: {{ .image | quote }}
          imagePullPolicy: {{ .root.Values.pullPolicy }}
          {{- with .args }}
          args: {{ toJson . }}
          {{- end }}
          env:
            {{- range $key, $value := .env }}
            - {name: {{ $key }}, value: {{ $value | quote }}}
            {{- end }}
          {{- if not .noPort }}
          ports:
            - {name: https, containerPort: 8443}
          readinessProbe:
            tcpSocket: {port: https}
            periodSeconds: 5
          {{- end }}
          resources:
            requests: {cpu: 10m, memory: 32Mi}
            {{- with .memoryLimit }}
            limits: {memory: {{ . | quote }}}
            {{- end }}
          {{- include "fp.containerSecurity" . | nindent 10 }}
          volumeMounts:
            {{- include "fp.mounts" . | nindent 12 }}
            {{- if .packages }}
            - {name: packages, mountPath: /packages, readOnly: {{ not .packagesWritable }}}
            {{- end }}
            {{- if .localSources }}
            - {name: sources, mountPath: /sources, readOnly: true}
            {{- end }}
      volumes:
        {{- include "fp.runtime" .secret | nindent 8 }}
        {{- if .packages }}
        - name: packages
          persistentVolumeClaim: {claimName: packages, readOnly: {{ not .packagesWritable }}}
        {{- end }}
        {{- if .localSources }}
        - name: sources
          persistentVolumeClaim: {claimName: sources, readOnly: true}
        {{- end }}
{{- end }}
