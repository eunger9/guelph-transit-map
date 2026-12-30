const test = require('node:test');
const assert = require('node:assert/strict');
const { GetVehiclePosition } = require('../app');

test('fleet label preserves leading zeros and letters independently of internal ID', () =>
{
    for (const label of ['196', '285E', '007'])
    {
        const bus = GetVehiclePosition({ vehicle: { id: '2196', label: ' ' + label + ' ' } });
        assert.equal(bus.vehicleLabel, label);
        assert.equal(bus.vehicleId, '2196');
    }
});

test('blank or missing descriptor never substitutes an ID for the label', () =>
{
    for (const vehicle of [undefined, {}, { label: '   ' }, { id: '2196' }])
    {
        const bus = GetVehiclePosition({ trip: { tripId: '1234' }, vehicle });
        assert.equal(bus.vehicleLabel, null);
        assert.equal(bus.vehicleId, vehicle?.id ?? null);
    }
});
