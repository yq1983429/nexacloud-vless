# nexacloud-vless: Node shell + sing-box core on a NexaCloud container.
# Slim runtime: no dependencies to install, only server.js + package.json are needed.
FROM node:22-alpine

# ca-certificates keeps the HTTPS download of the sing-box core working.
RUN apk add --no-cache ca-certificates

WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    HOSTNAME=0.0.0.0

# Only these two files matter at runtime; nothing else goes into the image.
COPY package.json ./
COPY server.js ./

EXPOSE 3000
CMD ["node", "server.js"]
