FROM node:22-alpine
RUN apk add --no-cache docker-cli
WORKDIR /opt/edwin
COPY package*.json ./
RUN npm install --omit=dev
COPY server.js ./
COPY public ./public
ENV NODE_ENV=production
EXPOSE 8080
CMD ["node", "server.js"]