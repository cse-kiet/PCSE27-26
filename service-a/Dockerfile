FROM node:20-alpine

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY index.js ./
COPY resource-metrics.js ./

USER node
EXPOSE 3000
CMD ["npm", "start"]
