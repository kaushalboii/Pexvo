# Single-container Pexvo rqbit HTTP streaming bridge (Render / Docker Hub official image)
FROM ikatson/rqbit:latest
ENV PORT=10000
EXPOSE 10000
CMD ["server", "start", "/home/rqbit/downloads", "--http-api-listen-addr", "0.0.0.0:10000", "--listen-port", "4240"]
