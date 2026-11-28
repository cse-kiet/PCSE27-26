FROM node:20-alpine

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY index.js ./

USER node
EXPOSE 3005
CMD ["npm", "start"]
