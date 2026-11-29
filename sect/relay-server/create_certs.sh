#!/bin/bash

# Generate TLS certificate and key for server IP
openssl req -x509 -newkey rsa:4096 -keyout server.key -out server.crt -days 365 -nodes -subj "/C=US/ST=State/L=City/O=Organization/CN=192.168.10.137" -addext "subjectAltName=IP:192.168.10.137"

# Generate RSA key pair for session key encryption
openssl genrsa -out private_key.pem 2048
openssl rsa -in private_key.pem -pubout -out public_key.pem

echo "Certificate files created:"
echo "- server.crt (TLS certificate)"
echo "- server.key (TLS private key)"
echo "- private_key.pem (RSA private key)"
echo "- public_key.pem (RSA public key - copy this to client)" 