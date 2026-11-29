import paho.mqtt.publish as publish

def mqtt_publish(topic, message):
    publish.single(topic, payload=message, hostname="localhost")