# Single-container Pexvo rqbit HTTP streaming bridge (Render / Docker Hub official image)
FROM ikatson/rqbit:latest

# rqbit reads top-level options via RQBIT_* env vars; passing them after
# "server start" fails clap argument parsing and keeps the health check hanging.
ENV PORT=10000
ENV RQBIT_HTTP_API_LISTEN_ADDR=0.0.0.0:10000
ENV RQBIT_LISTEN_PORT=4240
ENV RQBIT_UPNP_PORT_FORWARD_DISABLE=true
ENV RQBIT_LSD_DISABLE=true
ENV RQBIT_DHT_PERSISTENCE_DISABLE=true
ENV RQBIT_SESSION_PERSISTENCE_DISABLE=true
ENV CORS_ALLOW_REGEXP=^https://kaushalboii\.github\.io$

EXPOSE 10000
CMD ["server", "start", "/home/rqbit/downloads"]
