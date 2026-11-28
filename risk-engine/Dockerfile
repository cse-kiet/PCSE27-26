FROM node:20-alpine

RUN apk add --no-cache kubectl

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY index.js ./
COPY risk-core.js ./
COPY metrics.js ./

USER node
EXPOSE 3002
CMD ["npm", "start"]
