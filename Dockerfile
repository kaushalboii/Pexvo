# Single-container Pexvo rqbit HTTP streaming bridge (for Render / Docker hosts)
FROM ghcr.io/ikatson/rqbit:latest
ENV RQBIT_HTTP_API_LISTEN_ADDR=0.0.0.0:10000
EXPOSE 10000
CMD ["server", "start", "/tmp/pexvo", "--http-api-listen-addr", "0.0.0.0:10000", "--listen-port", "4240"]
