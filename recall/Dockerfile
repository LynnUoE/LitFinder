# The recall service: a static binary in an image with nothing else in it.
FROM golang:1.26-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY *.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /recall .

FROM scratch
# Root certificates, to reach OpenAlex over https
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=build /recall /recall
USER 65534:65534
EXPOSE 8090
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s CMD ["/recall", "-healthcheck"]
ENTRYPOINT ["/recall"]
