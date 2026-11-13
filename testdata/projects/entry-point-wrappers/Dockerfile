FROM node:22-alpine
RUN apk add --no-cache tini
WORKDIR /app
COPY . .
CMD ["tini", "--", "node", "server.js"]
