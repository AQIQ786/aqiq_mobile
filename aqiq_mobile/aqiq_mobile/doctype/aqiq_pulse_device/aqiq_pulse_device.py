from frappe.model.document import Document


class AqiqPulseDevice(Document):
	"""A phone enrolled for fingerprint / Face ID unlock of Aqiq Pulse.

	Only the device's PUBLIC key is stored. Fingerprints and face data never
	leave the phone."""
