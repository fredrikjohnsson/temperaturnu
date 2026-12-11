import Homey from 'homey';
import { reportTemperature, PowerSource } from './lib/api';

class TemperaturnuApp extends Homey.App {

  async onInit() {
    this.homey.flow.getActionCard('report-temperature').registerRunListener(async (args) => {
      await reportTemperature(args.hash, args.temperature);
      this.log('Temperature report accepted');
      return true;
    });
    const powerTypes = ['battery', 'mains', 'voltage'] as const;
    powerTypes.forEach((type) => {
      this.homey.flow.getActionCard(`report-temperature-${type}`).registerRunListener(async (args) => {
        const power: PowerSource = type === 'mains' ? { type } : { type, value: args[type] };
        await reportTemperature(args.hash, args.temperature, power);
        this.log('Temperature report accepted');
        return true;
      });
    });
    this.log('temperatur.nu app is running');
  }

}

module.exports = TemperaturnuApp;
