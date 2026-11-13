FROM node:24-alpine
# js-prueffactory does not run this Dockerfile, it only reads the base image
# from it. Every compose service with a build section builds it.
WORKDIR /app
COPY . .
CMD ["npm", "start"]
